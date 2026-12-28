import { getContext } from '../../../extensions.js';
import { eventSource, event_types, generateRaw } from '../../../../script.js';
import {
    IIG_MODULE_NAME,
    PREVIEW_CATEGORIES,
    DEFAULT_PREVIEW_TEMPLATES,
    buildPreviewPrompt,
    resolveStyle,
    getImageGenConfig,
    generatePreviewImage,
    resolveToDataUrl,
    splitDataUrl,
    collectPreviewReferences,
    collectKnownReferenceNames,
} from './preview-gen.js';
import {
    loadCatalogIndex,
    scoreAndShortlist,
    formatShortlistForPrompt,
    assemblePickedOutfit,
    buildCustomOutfitResult,
    estimateTokens,
} from './catalog-stylist.js';

const extensionName = "Clothes";
const LOG_PREFIX = "[Clothes]";

let clothesState = {
    // { id, type: 'char'|'user'|'npc', npc (npc items only), folder, name, description, images[], preview }
    items: [],
    npcs: [], // NPC names added by hand; names that only appear on items are picked up too
    previewTemplates: {}, // per-category prompt overrides for preview generation
    entityAliases: {}, // old name -> new name, for characters and personas that were renamed
    keptFolders: [], // "type:name" of vanished-name folders the user chose not to be offered again
    catalogUrl: '', // the outfit catalog site; empty means DEFAULT_CATALOG_URL
    activeCharItemId: null, // Legacy global fallback
    activeUserItemId: null // Legacy global fallback
};

let currentMode = 'clothes'; // 'clothes' | 'location'
// The NPC section is the clothes data scoped to one NPC: currentMode stays 'clothes'
// and currentType becomes 'npc', so equipping, tags and AI descriptions all work as is.
let npcSection = false;
let savedChatEntity = null; // the character tab to return to when leaving the NPC section
let previewBusy = false;
let activeProfileName = '';
let searchQuery = ''; // gallery search text, kept while the bar is open
let currentView = 'gallery'; // 'gallery' | 'edit'
let editingItemId = null;
let currentEntity = '';
let currentType = 'char'; // 'char' | 'user'
let currentFolder = 'All'; // 'All' | folderName
let currentSubCategory = 'all'; // 'all' | 'outfit' | 'hairstyle' | 'accessory' | 'makeup'
let editingItemTags = []; // string[]
let editingItemVariations = []; // { id, label, description, preview? }[]
let variationBusy = false;
let oocModalTarget = 'describe'; // 'describe' | 'suggest' | 'variations'
let filterActiveOnly = false;
let itemToDeleteId = null;

// --- VARIATION ID HELPERS ---
// An equipped clothes slot holds either "itemId" (the base look) or "itemId::varId"
// (one of the item's variations). Keeping it in a single string preserves full
// compatibility with existing chat metadata, renames, and exports.
function parseActiveId(rawId) {
    if (typeof rawId !== 'string' || !rawId) return { itemId: null, variationId: null };
    const sep = rawId.indexOf('::');
    if (sep === -1) return { itemId: rawId, variationId: null };
    return { itemId: rawId.slice(0, sep), variationId: rawId.slice(sep + 2) || null };
}

function makeActiveId(itemId, variationId) {
    if (!itemId) return null;
    return variationId ? `${itemId}::${variationId}` : itemId;
}

function getItemVariations(item) {
    return Array.isArray(item?.variations) ? item.variations.filter(v => v && v.id) : [];
}

/** Resolves an active slot value ("itemId" or "itemId::varId") to the item and variation. */
function resolveEquippedItem(rawId) {
    const { itemId, variationId } = parseActiveId(rawId);
    if (!itemId) return null;
    const item = clothesState.items.find(i => i.id === itemId);
    if (!item) return null;
    const variation = variationId ? getItemVariations(item).find(v => v.id === variationId) || null : null;
    const baseName = item.name || '';
    const displayName = variation
        ? (baseName ? `${baseName} — ${variation.label || 'Variation'}` : (variation.label || 'Variation'))
        : baseName;
    const description = (variation && variation.description) ? variation.description : (item.description || '');
    return { item, variation, displayName, description };
}

// --- CHAT SPECIFIC STATE ---
function getActiveItems(mode = currentMode) {
    const stContext = typeof getContext === 'function' ? getContext() : null;
    let entities = {};
    let isStContext = false;
    
    if (stContext && stContext.chatMetadata) {
        if (!stContext.chatMetadata[mode]) stContext.chatMetadata[mode] = {};
        if (!stContext.chatMetadata[mode].entities) stContext.chatMetadata[mode].entities = {};
        
        // Migrate old char/user layout to entities if needed (only for clothes)
        if (mode === 'clothes' && stContext.chatMetadata.clothes.char && !stContext.chatMetadata.clothes.entities[stContext.name2]) {
             stContext.chatMetadata.clothes.entities[stContext.name2 || 'Character'] = stContext.chatMetadata.clothes.char;
             delete stContext.chatMetadata.clothes.char;
        }
        if (mode === 'clothes' && stContext.chatMetadata.clothes.user && !stContext.chatMetadata.clothes.entities[stContext.name1]) {
             stContext.chatMetadata.clothes.entities[stContext.name1 || 'User'] = stContext.chatMetadata.clothes.user;
             delete stContext.chatMetadata.clothes.user;
        }
        
        entities = stContext.chatMetadata[mode].entities;
        isStContext = true;
    } else {
        // Global fallback
        if (!clothesState[`activeEntities_${mode}`]) clothesState[`activeEntities_${mode}`] = {};
        if (mode === 'clothes') {
            if (clothesState.activeCharItemId) {
                clothesState[`activeEntities_${mode}`]['Character'] = clothesState.activeCharItemId;
                clothesState.activeCharItemId = null;
            }
            if (clothesState.activeUserItemId) {
                clothesState[`activeEntities_${mode}`]['User'] = clothesState.activeUserItemId;
                clothesState.activeUserItemId = null;
            }
        }
        entities = clothesState[`activeEntities_${mode}`];
    }
    
    // Migrate string to object if mode === 'clothes'
    if (mode === 'clothes') {
        let changed = false;
        Object.keys(entities).forEach(name => {
            if (typeof entities[name] === 'string') {
                entities[name] = { outfit: entities[name] };
                changed = true;
            }
        });
        if (changed) {
            if (isStContext && typeof stContext.saveMetadataDebounced === 'function') {
                stContext.saveMetadataDebounced();
            } else if (!isStContext) {
                saveState();
            }
        }
    }
    
    return entities;
}

function setActiveItem(entityName, id, mode = currentMode, subCategory = 'outfit') {
    const stContext = typeof getContext === 'function' ? getContext() : null;
    let entitiesObj = null;
    let isStContext = false;
    
    if (stContext && stContext.chatMetadata) {
        if (!stContext.chatMetadata[mode]) stContext.chatMetadata[mode] = {};
        if (!stContext.chatMetadata[mode].entities) stContext.chatMetadata[mode].entities = {};
        entitiesObj = stContext.chatMetadata[mode].entities;
        isStContext = true;
    } else {
        if (!clothesState[`activeEntities_${mode}`]) clothesState[`activeEntities_${mode}`] = {};
        entitiesObj = clothesState[`activeEntities_${mode}`];
    }
    
    if (mode === 'clothes') {
        if (!entitiesObj[entityName] || typeof entitiesObj[entityName] === 'string') {
            entitiesObj[entityName] = {};
        }
        if (id) {
            entitiesObj[entityName][subCategory] = id;
        } else {
            delete entitiesObj[entityName][subCategory];
            if (Object.keys(entitiesObj[entityName]).length === 0) {
                delete entitiesObj[entityName];
            }
        }
    } else {
        // locations
        if (id) {
            entitiesObj[entityName] = id;
        } else {
            delete entitiesObj[entityName];
        }
    }
    
    if (isStContext) {
        if (typeof stContext.saveMetadataDebounced === 'function') stContext.saveMetadataDebounced();
    } else {
        saveState();
    }
}

function isMultiTagEnabled() {
    return localStorage.getItem('clothes_multi_tag') === 'true';
}

// Stored value may be a legacy single-tag string or an array of tags; always hand back an array.
function normalizeTagFilter(raw) {
    if (Array.isArray(raw)) return raw.filter(t => t);
    return raw ? [raw] : [];
}

function getActiveTagFilter(entityName, mode = currentMode) {
    const stContext = typeof getContext === 'function' ? getContext() : null;
    if (stContext && stContext.chatMetadata && stContext.chatMetadata[mode] && stContext.chatMetadata[mode].tagFilters) {
        return normalizeTagFilter(stContext.chatMetadata[mode].tagFilters[entityName]);
    }
    return clothesState[`activeTagFilters_${mode}`] ? normalizeTagFilter(clothesState[`activeTagFilters_${mode}`][entityName]) : [];
}

function setActiveTagFilter(entityName, tags, mode = currentMode) {
    const list = normalizeTagFilter(tags);
    const stContext = typeof getContext === 'function' ? getContext() : null;
    if (stContext && stContext.chatMetadata) {
        if (!stContext.chatMetadata[mode]) stContext.chatMetadata[mode] = {};
        if (!stContext.chatMetadata[mode].tagFilters) stContext.chatMetadata[mode].tagFilters = {};

        if (list.length) {
            stContext.chatMetadata[mode].tagFilters[entityName] = list;
        } else {
            delete stContext.chatMetadata[mode].tagFilters[entityName];
        }
        if (typeof stContext.saveMetadataDebounced === 'function') stContext.saveMetadataDebounced();
    } else {
        if (!clothesState[`activeTagFilters_${mode}`]) clothesState[`activeTagFilters_${mode}`] = {};
        if (list.length) {
            clothesState[`activeTagFilters_${mode}`][entityName] = list;
        } else {
            delete clothesState[`activeTagFilters_${mode}`][entityName];
        }
        saveState();
    }
}

// --- STSCRIPT INTEGRATION ---
function updateSTScriptVariables() {
    const stContext = getContext();
    const userName = stContext && stContext.name1 ? stContext.name1 : "User";
    const charName = stContext && stContext.name2 ? stContext.name2 : "Character";

    const trySet = (key, val) => {
        try {
            const stContext = getContext();
            if (stContext && stContext.variables && stContext.variables.global && typeof stContext.variables.global.set === 'function') {
                stContext.variables.global.set(key, val);
                return true;
            }
        } catch (e) {
            console.error(e);
        }
        return false;
    };

    const doRetrySet = (key, val) => {
        if (!trySet(key, val)) {
            const iv = setInterval(() => {
                if (trySet(key, val)) clearInterval(iv);
            }, 500);
            setTimeout(() => clearInterval(iv), 5000);
        }
    };

    ['clothes', 'location'].forEach(mode => {
        const activeItems = getActiveItems(mode);
        let userText = "";
        let charText = "";

        Object.keys(activeItems).forEach(entityName => {
            const itemObjOrId = activeItems[entityName];
            const itemIds = mode === 'clothes' ? Object.values(itemObjOrId || {}) : [itemObjOrId];

            itemIds.forEach(rawId => {
                const resolved = mode === 'clothes' ? resolveEquippedItem(rawId) : null;
                const item = resolved ? resolved.item : clothesState.items.find(i => i.id === rawId);
                if (item) {
                    const subCatNames = { outfit: 'Outfit', hairstyle: 'Hairstyle', accessory: 'Accessories', makeup: 'Makeup' };
                    const modeLabel = mode === 'location' ? 'Location' : (subCatNames[item.subCategory || 'outfit'] || 'Outfit');
                    const nameStr = resolved ? resolved.displayName : item.name;
                    const descStr = resolved ? resolved.description : item.description;
                    let text = `${entityName}'s ${modeLabel}: ${nameStr}`;
                    if (item.tags && item.tags.length > 0) text += " (" + item.tags.join(", ") + ")";
                    if (descStr) text += "\n" + descStr;

                    if (entityName === userName) {
                        if (userText) userText += "\n\n";
                        userText += text;
                    } else {
                        if (charText) charText += "\n\n";
                        charText += text;
                    }
                }
            });
        });

        doRetrySet(`${mode}_user`, userText);
        doRetrySet(`${mode}_char`, charText);

        // For locations: also set image variables when image injection mode is active
        if (mode === 'location') {
            const injectMode = localStorage.getItem('location_inject_mode') || 'text';
            let userImg = '';
            let charImg = '';

            if (injectMode === 'image') {
                Object.keys(activeItems).forEach(entityName => {
                    const itemId = activeItems[entityName];
                    const item = clothesState.items.find(i => i.id === itemId);
                    if (item) {
                        const img = getItemImages(item)[0] || '';
                        if (entityName === userName) {
                            userImg = img;
                        } else {
                            charImg = img;
                        }
                    }
                });
            }

            doRetrySet('location_user_image', userImg);
            doRetrySet('location_char_image', charImg);
        }
    });
}

function generateId() {
    return Math.random().toString(36).substr(2, 9);
}

function compressImage(dataUrl, maxWidth, maxHeight, quality = 0.8) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            let width = img.width;
            let height = img.height;
            
            if (width > maxWidth || height > maxHeight) {
                const ratio = Math.min(maxWidth / width, maxHeight / height);
                width = width * ratio;
                height = height * ratio;
            }
            
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);
            
            resolve(canvas.toDataURL('image/webp', quality));
        };
        // Without this a picture that fails to decode left the promise pending forever
        img.onerror = () => reject(new Error('Could not decode the image'));
        img.src = dataUrl;
    });
}

// --- IMAGE STORAGE ON DISK ---
// Images used to be kept inline as base64 data URLs, which meant every picture
// ended up inside SillyTavern's settings.json (and localStorage). A wardrobe of
// any size bloats that file until the page chokes on it. Images now go to
// user/images/clothes/ and an item only remembers the path.
const CL_IMAGE_FOLDER = 'clothes';
const CL_UPLOAD_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);
const clDataUrlCache = new Map();

function isDataUrl(src) {
    return typeof src === 'string' && src.startsWith('data:');
}

function parseDataUrl(dataUrl) {
    const comma = dataUrl.indexOf(',');
    if (comma === -1) throw new Error('Malformed data URL');
    const head = dataUrl.slice(5, comma);
    if (!head.includes('base64')) throw new Error('Only base64 data URLs are supported');
    let format = (head.split(';')[0].split('/')[1] || 'png').toLowerCase();
    if (format === 'jpeg') format = 'jpg';
    return { format, base64: dataUrl.slice(comma + 1).trim() };
}

/** Reads an item's images regardless of which storage generation it came from. */
function getItemImages(item) {
    if (!item) return [];
    if (item.images && item.images.length > 0) return item.images.filter(Boolean);
    return item.imageBase64 ? [item.imageBase64] : [];
}

/** Writes one data URL into user/images/clothes/ and returns its path. */
async function clUploadImage(dataUrl, prefix = 'item') {
    let parsed = parseDataUrl(dataUrl);
    if (!CL_UPLOAD_FORMATS.has(parsed.format)) {
        // The server only accepts known media types, so re-encode anything exotic
        parsed = parseDataUrl(await compressImage(dataUrl, 4096, 4096, 0.9));
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${String(prefix).replace(/[^\w-]/g, '')}_${stamp}_${Math.random().toString(36).slice(2, 6)}`;

    const stContext = getContext();
    const headers = (stContext && typeof stContext.getRequestHeaders === 'function')
        ? stContext.getRequestHeaders()
        : { 'Content-Type': 'application/json' };

    const res = await fetch('/api/images/upload', {
        method: 'POST',
        headers: headers,
        body: JSON.stringify({
            image: parsed.base64,
            format: parsed.format,
            ch_name: CL_IMAGE_FOLDER,
            filename: filename,
        }),
    });

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(text || `Upload failed: ${res.status}`);
    }
    const out = await res.json();
    if (!out || !out.path) throw new Error('Upload returned no path');
    return out.path;
}

/** Resolves a stored image (path or data URL) to a data URL, for vision APIs. */
async function clImageToDataUrl(src) {
    if (!src) return '';
    if (isDataUrl(src)) return src;
    if (clDataUrlCache.has(src)) return clDataUrlCache.get(src);
    try {
        const url = (src.startsWith('http') || src.startsWith('/')) ? src : '/' + src;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(new Error('Could not read image file'));
            reader.readAsDataURL(blob);
        });
        clDataUrlCache.set(src, dataUrl);
        return dataUrl;
    } catch (e) {
        console.error(`${LOG_PREFIX} could not load image ${src}:`, e);
        return '';
    }
}

/** Resolves a list of stored images to data URLs, dropping any that fail. */
async function clImagesToDataUrls(sources) {
    const resolved = await Promise.all((sources || []).map(s => clImageToDataUrl(s)));
    return resolved.filter(Boolean);
}

/** True if any item still points at this image, as a photo, its preview, or a variation preview. */
function isImageReferenced(src) {
    if (!src) return false;
    return (clothesState.items || []).some(item =>
        item.preview === src
        || getItemImages(item).includes(src)
        || getItemVariations(item).some(v => v.preview === src));
}

/**
 * Best-effort removal of an image file we own. Never throws.
 * Call this only after the state no longer references the file — anything still
 * in use is left on disk.
 */
async function clDeleteImageFile(src) {
    if (!src || isDataUrl(src)) return;
    if (!src.includes(`/${CL_IMAGE_FOLDER}/`)) return; // not ours, leave it alone
    if (isImageReferenced(src)) return; // still used by some item
    try {
        const stContext = getContext();
        const headers = (stContext && typeof stContext.getRequestHeaders === 'function')
            ? stContext.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
        await fetch('/api/images/delete', {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({ path: src.replace(/^\//, '') }),
        });
        clDataUrlCache.delete(src);
    } catch (e) {
        console.error(`${LOG_PREFIX} could not delete image ${src}:`, e);
    }
}

/** Uploads any inline data URLs in a list, keeping already-stored paths as-is. */
async function clPersistImages(sources, prefix) {
    const out = [];
    for (const src of (sources || []).filter(Boolean)) {
        if (!isDataUrl(src)) {
            out.push(src);
            continue;
        }
        try {
            out.push(await clUploadImage(src, prefix));
        } catch (e) {
            console.error(`${LOG_PREFIX} upload failed, keeping image inline:`, e);
            out.push(src); // Better a bloated setting than a lost picture
        }
    }
    return out;
}

/** How much of the wardrobe is still sitting inline in the settings file. */
function getInlineImageStats() {
    let count = 0;
    let bytes = 0;
    (clothesState.items || []).forEach(item => {
        getItemImages(item).forEach(src => {
            if (isDataUrl(src)) {
                count++;
                bytes += Math.floor(src.length * 0.75); // base64 -> approximate raw bytes
            }
        });
    });
    return { count, bytes };
}

function updateStorageStatus() {
    const $status = $('#cl-storage-status');
    if (!$status.length) return;
    const { count, bytes } = getInlineImageStats();
    if (count === 0) {
        $status.css('color', '').text('All images are stored on disk.');
    } else {
        $status.css('color', '#f59e0b').text(`${count} image(s) still embedded in settings — about ${formatBytes(bytes)}.`);
    }
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Moves every inline image out of the settings file and onto disk.
 * An image that fails to upload is left inline rather than dropped.
 */
async function migrateImagesToDisk(onProgress) {
    const items = clothesState.items || [];
    const total = getInlineImageStats().count;
    let moved = 0;
    let failed = 0;
    let freed = 0;

    for (const item of items) {
        const images = getItemImages(item);
        if (!images.length) continue;

        const next = [];
        for (const src of images) {
            if (!isDataUrl(src)) {
                next.push(src);
                continue;
            }
            try {
                const path = await clUploadImage(src, item.id);
                freed += Math.floor(src.length * 0.75);
                next.push(path);
                moved++;
            } catch (e) {
                console.error(`${LOG_PREFIX} migration failed for item ${item.id}:`, e);
                next.push(src);
                failed++;
            }
            if (typeof onProgress === 'function') onProgress(moved + failed, total);
        }

        item.images = next;
        item.imageBase64 = next[0] || '';
    }

    if (moved > 0) {
        saveState();
        updateSTScriptVariables();
        updateContext();
    }
    return { moved, failed, freed, total };
}

// --- UI INJECTION ---
function attachToUI() {
    if ($('#extensionsMenu').length > 0 && $('#clothes-menu-item-container').length === 0) {
        $('#extensionsMenu').append(`
            <div id="clothes-menu-item-container" class="extension_container interactable" tabindex="0">
                <div id="clothes-wand-item" class="list-group-item flex-container flexGap5 interactable" tabindex="0" style="align-items: center;">
                    <i class="fa-fw fa-solid fa-shirt"></i>
                    <span>Clothes</span>
                </div>
            </div>
        `);
        $('#clothes-wand-item').on('click', () => {
            showModalOnTop();
            fitHeader();
            currentView = 'gallery';
            
            renderTabs();
            loadProfiles();
            switchTab();
            if (catalogSection) openCatalogView(); // reopen where the user left off
        });
    }
}

/*
 * The modal opens in the browser's top layer (popover API). Some themes and
 * extensions put a transform or perspective on <html> or <body>; then a
 * position: fixed modal inside <body> is measured from the page instead of
 * the screen and opens somewhere at the bottom. The top layer ignores all of
 * that and is drawn above everything, including other extensions' overlays.
 * Toasts are lifted after it so they stay visible.
 */
const canUseTopLayer = typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;
let toastWatcher = null;

function liftToasts() {
    const box = document.getElementById('toast-container');
    if (!box || !canUseTopLayer) return;
    if (!box.hasAttribute('popover')) box.setAttribute('popover', 'manual');
    try {
        if (box.matches(':popover-open')) box.hidePopover();
        box.showPopover();
    } catch (e) { /* the container is gone or the browser is old */ }
}

function showModalOnTop() {
    const modal = document.getElementById('cl-modal');
    if (!modal) return;
    modal.style.display = 'block';
    if (!canUseTopLayer) return;
    if (!modal.hasAttribute('popover')) modal.setAttribute('popover', 'manual');
    try {
        if (modal.matches(':popover-open')) modal.hidePopover();
        modal.showPopover();
    } catch (e) { /* stays a normal fixed overlay */ }
    liftToasts();
    if (!toastWatcher && document.body) {
        toastWatcher = new MutationObserver((list) => {
            if (modal.matches(':popover-open') && list.some(m => [...m.addedNodes].some(n => n.id === 'toast-container'))) liftToasts();
        });
        toastWatcher.observe(document.body, { childList: true });
    }
}

function hideModalFromTop() {
    const modal = document.getElementById('cl-modal');
    if (!modal) return;
    modal.style.display = 'none';
    try {
        if (modal.matches(':popover-open')) modal.hidePopover();
    } catch (e) { /* nothing to undo */ }
    modal.removeAttribute('popover');
    const box = document.getElementById('toast-container');
    if (box?.hasAttribute('popover')) {
        try { if (box.matches(':popover-open')) box.hidePopover(); } catch (e) { /* ignore */ }
        box.removeAttribute('popover');
    }
}

function buildModal() {
    $(`
    <div id="cl-modal">
        <div class="cl-flex-center">
            <div class="cl-flex-container">
                <div class="cl-header">
                    <div style="display:flex; gap:6px; align-items:center;">
                        <button class="cl-mode-btn active" data-mode="clothes" title="Clothes" aria-label="Clothes"><i class="fa-solid fa-shirt"></i></button>
                        <button class="cl-mode-btn" data-mode="location" title="Locations" aria-label="Locations"><i class="fa-solid fa-map-location-dot"></i></button>
                        <button class="cl-mode-btn" data-mode="npc" title="NPC wardrobe" aria-label="NPC wardrobe"><i class="fa-solid fa-user-group"></i></button>
                        <button class="cl-mode-btn" data-mode="catalog" title="Outfit catalog" aria-label="Outfit catalog"><i class="fa-solid fa-book-open"></i></button>
                    </div>
                    <div class="cl-header-right">
                        <button type="button" class="cl-header-icon-btn" id="cl-btn-catalog-stylist" title="AI Stylist: pick outfits from Catalog by RP" aria-label="AI Stylist"><i class="fa-solid fa-wand-magic-sparkles"></i></button>
                        <div class="cl-header-menu-wrap" id="cl-header-menu-wrap">
                            <button type="button" class="cl-header-icon-btn" id="cl-btn-header-menu" title="More actions" aria-label="More actions"><i class="fa-solid fa-ellipsis-vertical"></i></button>
                            <div class="cl-header-menu-list" id="cl-header-menu-list" style="display:none;">
                                <button type="button" class="cl-header-menu-item" id="cl-btn-catalog-open" style="display:none;"><i class="fa-solid fa-arrow-up-right-from-square"></i><span>Open catalog in new tab</span></button>
                                <button type="button" class="cl-header-menu-item" id="cl-btn-catalog-reload" style="display:none;"><i class="fa-solid fa-rotate-right"></i><span>Reload catalog</span></button>
                                <button type="button" class="cl-header-menu-item" id="cl-btn-search"><i class="fa-solid fa-magnifying-glass"></i><span>Search</span></button>
                                <button type="button" class="cl-header-menu-item" id="cl-btn-filter-active"><i class="fa-solid fa-eye-slash"></i><span>Equipped only</span></button>
                                <button type="button" class="cl-header-menu-item" id="cl-btn-sort"><i class="fa-solid fa-arrow-down-short-wide"></i><span id="cl-sort-label">Oldest first</span></button>
                                <button type="button" class="cl-header-menu-item" id="cl-btn-clear-all"><i class="fa-solid fa-ban"></i><span>Unequip all</span></button>
                                <div class="cl-header-menu-sep"></div>
                                <button type="button" class="cl-header-menu-item" id="cl-btn-settings"><i class="fa-solid fa-gear"></i><span>Settings</span></button>
                            </div>
                        </div>
                        <button type="button" class="cl-header-icon-btn cl-close" id="cl-btn-close" title="Close" aria-label="Close"><i class="fa-solid fa-xmark"></i></button>
                    </div>
                </div>

                <div class="cl-tabs">
                    <!-- Tabs are dynamically rendered here -->
                </div>

                <!-- NPC picker: only shown in the NPC section -->
                <div id="cl-npc-bar" style="display:none;">
                    <div class="cl-npc-add">
                        <input type="text" id="cl-npc-name-input" class="cl-input-field" maxlength="60" placeholder="Add an NPC by name..." autocomplete="off">
                        <button class="cl-btn cl-btn-secondary cl-npc-btn" id="cl-btn-npc-add" title="Add NPC"><i class="fa-solid fa-plus"></i></button>
                        <button class="cl-btn cl-btn-secondary cl-npc-btn" id="cl-btn-npc-remove" title="Remove the selected NPC"><i class="fa-solid fa-user-minus"></i></button>
                    </div>
                    <div class="cl-suggested-tags" id="cl-npc-suggest"></div>
                </div>

                <!-- GALLERY VIEW -->
                <div class="cl-content cl-view active" id="cl-view-gallery">
                    <div class="cl-search-bar" id="cl-search-bar" style="display:none;">
                        <i class="fa-solid fa-magnifying-glass cl-search-icon"></i>
                        <input type="text" id="cl-search-input" class="cl-input-field" placeholder="Search name or description..." autocomplete="off">
                        <i class="fa-solid fa-xmark cl-search-clear interactable" id="cl-search-clear" title="Clear search"></i>
                    </div>
                    <div class="cl-gallery-header" style="display:flex; gap:10px;">
                        <div id="cl-folder-wrapper" style="flex:1; min-width:0;">
                            <select id="cl-folder-select" class="cl-select-field">
                                <option value="All">All Outfits</option>
                            </select>
                        </div>
                        <div id="cl-subcategory-wrapper" style="flex:1; min-width:0;">
                            <select id="cl-subcategory-select" class="cl-select-field">
                                <option value="all">All Categories</option>
                                <option value="outfit">Outfit</option>
                                <option value="hairstyle">Hairstyle</option>
                                <option value="accessory">Accessories</option>
                                <option value="makeup">Makeup</option>
                            </select>
                        </div>
                    </div>
                    <div class="cl-gallery-tags-filter" id="cl-gallery-tags-filter">
                        <!-- Filter tags will be rendered here -->
                    </div>
                    <div class="cl-folder-banner" id="cl-folder-banner" style="display:none;"></div>
                    <div class="cl-gallery-grid" id="cl-gallery-grid">
                        <!-- Cards go here -->
                    </div>
                </div>

                <!-- CATALOG VIEW: the outfit catalog site, embedded -->
                <div class="cl-content cl-view" id="cl-view-catalog">
                    <div class="cl-catalog-empty" id="cl-catalog-empty" style="display:none;">
                        No catalog address yet. Add it in Settings → Outfit Catalog.
                    </div>
                    <iframe id="cl-catalog-frame" title="Outfit catalog" allow="clipboard-write; clipboard-read; fullscreen" referrerpolicy="no-referrer"></iframe>
                </div>

                <!-- EDIT VIEW -->
                <div class="cl-content cl-view" id="cl-view-edit">
                    <button class="cl-btn cl-btn-secondary" id="cl-btn-back-gallery" style="margin-top:0; margin-bottom:15px; width:auto; padding: 8px 15px;"><i class="fa-solid fa-arrow-left"></i> Back</button>

                    <div class="cl-multi-image-grid" id="cl-multi-image-grid">
                        <!-- slots rendered dynamically -->
                    </div>
                    <input type="file" id="cl-file-edit" accept="image/*" multiple style="display:none;">

                    <div id="cl-edit-subcategory-wrapper" style="margin-bottom:15px;">
                        <span class="cl-label" id="cl-edit-label-subcategory" style="margin-top:0;">Category</span>
                        <select id="cl-subcategory-edit" class="cl-select-field">
                            <option value="outfit">Outfit</option>
                            <option value="hairstyle">Hairstyle</option>
                            <option value="accessory">Accessories</option>
                            <option value="makeup">Makeup</option>
                        </select>
                    </div>

                    <span class="cl-label" id="cl-edit-label-name" style="margin-top:0;">Name</span>
                    <input type="text" id="cl-name-edit" class="cl-input-field" placeholder="E.g., Casual Dress">

                    <span class="cl-label">Tags (Press Enter or + to add)</span>
                    <div style="display:flex; gap: 8px; align-items: stretch;">
                        <input type="text" id="cl-tags-input-edit" class="cl-input-field" placeholder="E.g., casual, summer, office..." style="flex-grow: 1; margin: 0;">
                        <button class="cl-btn cl-btn-secondary" id="cl-btn-add-tag" style="margin: 0; width: 45px; padding: 0; display:flex; align-items:center; justify-content:center; flex-shrink: 0;"><i class="fa-solid fa-plus"></i></button>
                    </div>
                    <div class="cl-tags-container" id="cl-tags-list-edit"></div>
                    <div class="cl-suggested-tags" id="cl-tags-suggested-edit"></div>

                    <span class="cl-label" id="cl-edit-label-desc">Outfit Description (Context)</span>
                    <textarea id="cl-desc-edit" class="cl-input-field" style="resize:vertical; min-height:80px;" placeholder="AI will describe the outfit here, or write manually..."></textarea>

                    <div class="cl-ai-actions-row">
                        <button class="cl-btn" id="cl-btn-describe-edit" title="Hold or Right-Click to add an OOC note"><i class="fa-solid fa-wand-magic-sparkles"></i> Describe with AI</button>
                        <button class="cl-btn cl-btn-secondary" id="cl-btn-suggest-edit" title="Suggest an outfit based on the current RP (Hold or Right-Click to add an OOC note)"><i class="fa-solid fa-lightbulb"></i> Suggest outfit</button>
                    </div>

                    <div id="cl-preview-block">
                        <span class="cl-label">Card preview</span>
                        <div class="cl-preview-row">
                            <div class="cl-preview-box" id="cl-preview-box"></div>
                            <div class="cl-preview-side">
                                <button class="cl-btn" id="cl-btn-gen-preview" style="margin-top:0;"><i class="fa-solid fa-image"></i> Generate preview</button>
                                <button class="cl-btn cl-btn-secondary" id="cl-btn-remove-preview" style="margin-top:8px;"><i class="fa-solid fa-trash"></i> Remove preview</button>
                                <div class="cl-preview-hint">Drawn from the description above, square. The photos you attached stay untouched.</div>
                            </div>
                        </div>
                    </div>

                    <div id="cl-variations-block">
                        <span class="cl-label">Variations (Stack)</span>
                        <div class="cl-var-toolbar">
                            <button class="cl-btn" id="cl-btn-gen-variations" title="AI splits the outfit into lighter/undressed variations (Hold or Right-Click to add an OOC note)"><i class="fa-solid fa-layer-group"></i> Auto-split with AI</button>
                            <button class="cl-btn cl-btn-secondary" id="cl-btn-add-variation" title="Add a variation manually"><i class="fa-solid fa-plus"></i></button>
                        </div>
                        <button class="cl-btn cl-btn-secondary" id="cl-btn-gen-all-var-previews" style="display:none; margin-top:8px;"><i class="fa-solid fa-images"></i> Generate previews for all variations</button>
                        <div class="cl-preview-hint" id="cl-variations-hint">Removes outer layers, shoes or pieces as variations stacked inside this card. The label is drawn over the preview automatically.</div>
                        <div class="cl-variations-list" id="cl-variations-list"></div>
                    </div>

                    <button class="cl-btn cl-btn-secondary" id="cl-btn-save-edit" style="margin-top: 10px;"><i class="fa-solid fa-floppy-disk"></i> Save Changes</button>
                </div>

                <!-- SETTINGS PANE -->
                <div class="cl-content cl-view" id="cl-view-settings">
                    <div style="margin-bottom: 15px;">
                        <span class="cl-label" style="margin-top:0;">Theme</span>
                        <select id="cl-setting-theme" class="cl-select-field">
                            <option value="blue">Blue (Default)</option>
                            <option value="grey">Grey</option>
                            <option value="rose">Rose</option>
                            <option value="emerald">Emerald</option>
                            <option value="auto">Tavern Auto</option>
                        </select>
                    </div>

                    <div style="display:flex; gap:15px; margin-bottom:15px;">
                        <div style="flex:1;">
                            <span class="cl-label" style="margin-top:0;">Clothes Prompt</span>
                            <select id="cl-setting-prompt" class="cl-select-field">
                                <option value="brief">Brief</option>
                                <option value="detailed">Detailed</option>
                            </select>
                        </div>
                        <div style="flex:1;">
                            <span class="cl-label" style="margin-top:0;">Locations Prompt</span>
                            <select id="cl-setting-loc-prompt" class="cl-select-field">
                                <option value="brief">Brief</option>
                                <option value="detailed">Detailed</option>
                            </select>
                        </div>
                    </div>

                    <div style="margin-bottom: 15px;">
                        <span class="cl-label">Grid Columns (Mobile)</span>
                        <select id="cl-setting-grid" class="cl-select-field">
                            <option value="auto">Auto (Responsive)</option>
                            <option value="2">2 Columns</option>
                            <option value="3">3 Columns</option>
                        </select>
                    </div>

                    <div style="display:flex; gap:15px; margin-bottom:15px;">
                        <div style="flex:1;">
                            <span class="cl-label" style="margin-top:0;">Clothes Depth</span>
                            <input type="number" id="cl-setting-depth" class="cl-input-field" value="0" min="0" max="999">
                        </div>
                        <div style="flex:1;">
                            <span class="cl-label" style="margin-top:0;">Locations Depth</span>
                            <input type="number" id="cl-setting-loc-depth" class="cl-input-field" value="0" min="0" max="999">
                        </div>
                    </div>

                    <div style="display:flex; gap:15px; margin-bottom:15px;">
                        <div style="flex:1;">
                            <span class="cl-label" style="margin-top:0;">Clothes Max Tokens</span>
                            <input type="number" id="cl-setting-max-tokens" class="cl-input-field" value="4000" min="10" max="100000">
                        </div>
                        <div style="flex:1;">
                            <span class="cl-label" style="margin-top:0;">Locations Max Tokens</span>
                            <input type="number" id="cl-setting-loc-max-tokens" class="cl-input-field" value="4000" min="10" max="100000">
                        </div>
                    </div>

                    <div style="margin-bottom: 15px;">
                        <span class="cl-label">Location Injection Mode</span>
                        <select id="cl-setting-loc-inject" class="cl-select-field">
                            <option value="text">Text Description</option>
                            <option value="image">Image Attachment (Multimodal)</option>
                        </select>
                    </div>

                    <label class="cl-checkbox-wrapper" style="margin-top: 15px;">
                        <input type="checkbox" id="cl-setting-multi-tag" class="cl-checkbox">
                        <div class="cl-checkbox-custom"></div>
                        <span style="color:#E5E7EB; font-size:0.9em;">Select multiple tags at once when filtering</span>
                    </label>

                    <label class="cl-checkbox-wrapper">
                        <input type="checkbox" id="cl-setting-fullscreen" class="cl-checkbox">
                        <div class="cl-checkbox-custom"></div>
                        <span style="color:#E5E7EB; font-size:0.9em;">Fullscreen (opens edge to edge, handy on a phone)</span>
                    </label>

                    <div style="margin-bottom: 15px;">
                        <span class="cl-label">Quick Access Button</span>
                        <select id="cl-setting-quick-icon" class="cl-select-field">
                            <option value="off">Disabled</option>
                            <option value="chatbar">Icon near chat bar</option>
                            <option value="float">Floating button</option>
                        </select>
                    </div>

                    <hr style="border:0; border-top:1px solid rgba(255,255,255,0.05); margin:15px 0;">

                    <span class="cl-label">API Connection Profile (Must support Vision!)</span>
                    <div style="display: flex; gap: 8px;">
                        <select id="cl-api-profile-select" class="cl-select-field" style="flex: 1;"></select>
                        <button id="cl-btn-sync-profiles" class="cl-btn cl-btn-secondary" style="margin-top: 0; width: auto; padding: 8px 12px;" title="Sync"><i class="fa-solid fa-arrows-rotate"></i></button>
                    </div>
                    <button id="cl-btn-test-profile" class="cl-btn cl-btn-secondary" style="margin-top: 10px;">Test Connection</button>
                    <div id="cl-api-status" class="cl-status-text"></div>

                    <hr style="border:0; border-top:1px solid rgba(255,255,255,0.05); margin:20px 0 15px 0;">

                    <span class="cl-label">Outfit Catalog</span>
                    <input type="text" id="cl-setting-catalog-url" class="cl-input-field" placeholder="https://ann22cadis.github.io/outfit-catalog/" autocomplete="off" spellcheck="false">
                    <p style="font-size:0.8em; color:#9CA3AF; margin:6px 0 0 0; line-height:1.4;">
                        The site opened by the <i class="fa-solid fa-book-open"></i> tab. Leave empty for the default address.
                    </p>

                    <hr style="border:0; border-top:1px solid rgba(255,255,255,0.05); margin:20px 0 15px 0;">

                    <span class="cl-label">Preview Generation</span>
                    <p style="font-size:0.8em; color:#9CA3AF; margin:4px 0 10px 0; line-height:1.4;">
                        Uses the connection from SillyImages (provider, key, model) and, when its "force style" is on, its active style. Nothing is changed in SillyImages.
                    </p>
                    <div id="cl-preview-conn-status" class="cl-status-text" style="margin-top:0; text-align:left;"></div>
                    <div id="cl-preview-style-status" class="cl-status-text" style="text-align:left;"></div>

                    <span class="cl-label">Prompt for</span>
                    <select id="cl-setting-preview-cat" class="cl-select-field">
                        <option value="outfit">Outfit</option>
                        <option value="hairstyle">Hairstyle</option>
                        <option value="accessory">Accessories</option>
                        <option value="makeup">Makeup</option>
                    </select>
                    <textarea id="cl-setting-preview-template" class="cl-input-field" spellcheck="false" style="resize:vertical; min-height:200px; margin-top:8px; font-family:monospace; font-size:0.8em; line-height:1.4;"></textarea>
                    <p style="font-size:0.78em; color:#9CA3AF; margin:6px 0 0 0; line-height:1.4;">
                        <code>{{style}}</code> the style, <code>{{description}}</code> the item description, <code>{{reference_note}}</code> the "exact appearance" line, added only when a reference is picked.
                    </p>
                    <button id="cl-btn-preview-reset" class="cl-btn cl-btn-secondary" style="margin-top: 10px;"><i class="fa-solid fa-rotate-left"></i> Reset this prompt to default</button>

                    <hr style="border:0; border-top:1px solid rgba(255,255,255,0.05); margin:20px 0 15px 0;">

                    <span class="cl-label">Image Storage</span>
                    <p style="font-size:0.8em; color:#9CA3AF; margin:4px 0 10px 0; line-height:1.4;">
                        New images are saved to <code>user/images/${CL_IMAGE_FOLDER}/</code>.
                        Older ones may still be embedded in SillyTavern's settings file, which can make it huge and crash the page.
                    </p>
                    <div id="cl-storage-status" class="cl-status-text"></div>
                    <button id="cl-btn-migrate-images" class="cl-btn cl-btn-secondary" style="margin-top: 10px;"><i class="fa-solid fa-hard-drive"></i> Move images to disk</button>

                    <hr style="border:0; border-top:1px solid rgba(255,255,255,0.05); margin:20px 0 15px 0;">
                    <button class="cl-btn" id="cl-btn-save-settings"><i class="fa-solid fa-check"></i> Save Settings</button>
                </div>

            </div>
        </div>

        <!-- Custom OOC Modal -->
        <div id="cl-custom-prompt-modal" class="cl-modal-overlay" style="display:none;">
            <div class="cl-modal-box">
                <h3 id="cl-custom-prompt-title" style="margin-top:0; color:#E5E7EB; font-size:1.1em;">Describe with AI</h3>
                <p style="font-size:0.85em; color:#9CA3AF; margin-bottom:10px;">Add OOC instructions (optional):</p>
                <textarea id="cl-custom-ooc-input" class="cl-input-field" style="min-height:80px; resize:vertical;" placeholder="E.g., It's a cyberpunk style, focus on neon colors..."></textarea>
                <div style="display:flex; justify-content:center; gap:10px; margin-top:15px;">
                    <button class="cl-btn cl-btn-secondary" id="cl-btn-cancel-ooc" style="flex:1; margin:0; padding:10px;">Cancel</button>
                    <button class="cl-btn" id="cl-btn-generate-ooc" style="flex:1; margin:0; padding:10px;"><i class="fa-solid fa-wand-magic-sparkles"></i> Generate</button>
                </div>
            </div>
        </div>

        <!-- Variation Stack Picker Modal -->
        <div id="cl-variation-picker-modal" class="cl-modal-overlay" style="display:none;">
            <div class="cl-modal-box cl-var-picker-box">
                <div class="cl-var-picker-header">
                    <h3 id="cl-var-picker-title" style="margin:0; color:#E5E7EB; font-size:1.05em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">Outfit Variations</h3>
                    <div style="display:flex; gap:8px; align-items:center; flex-shrink:0;">
                        <button class="cl-card-btn" id="cl-var-picker-edit" title="Edit outfit & variations" style="flex:none; padding:6px 10px;"><i class="fa-solid fa-pen"></i></button>
                        <i class="fa-solid fa-xmark cl-close" id="cl-var-picker-close"></i>
                    </div>
                </div>
                <div class="cl-var-picker-grid" id="cl-var-picker-grid"></div>
                <div style="display:flex; justify-content:center; gap:10px; margin-top:12px;">
                    <button class="cl-btn cl-btn-secondary" id="cl-var-picker-unequip" style="flex:1; margin:0; padding:10px; display:none;"><i class="fa-solid fa-ban"></i> Unequip</button>
                    <button class="cl-btn cl-btn-secondary" id="cl-var-picker-done" style="flex:1; margin:0; padding:10px;">Close</button>
                </div>
            </div>
        </div>

        <!-- Catalog AI Stylist Modal (pick ready & mix-and-match outfits from catalog by RP) -->
        <div id="cl-catalog-stylist-modal" class="cl-modal-overlay" style="display:none;">
            <div class="cl-modal-box cl-stylist-box">
                <div class="cl-var-picker-header">
                    <h3 style="margin:0; color:#E5E7EB; font-size:1.05em; display:flex; align-items:center; gap:8px;">
                        <i class="fa-solid fa-wand-magic-sparkles" style="color:var(--cl-accent);"></i>
                        <span>Catalog Stylist (RP)</span>
                    </h3>
                    <div style="display:flex; gap:10px; align-items:center;">
                        <i class="fa-solid fa-rotate-right cl-settings-icon interactable" id="cl-stylist-reload" title="Reload catalog data" style="margin:0; font-size:0.95em;"></i>
                        <i class="fa-solid fa-xmark cl-close" id="cl-stylist-close"></i>
                    </div>
                </div>

                <div class="cl-stylist-controls">
                    <div class="cl-stylist-row">
                        <span class="cl-label" style="margin:0 0 5px 0;">For</span>
                        <div class="cl-catalog-add-chips" id="cl-stylist-who"></div>
                    </div>
                    <div class="cl-stylist-row">
                        <span class="cl-label" style="margin:0 0 5px 0;">Mode</span>
                        <div class="cl-catalog-add-chips" id="cl-stylist-mode">
                            <div class="cl-tag-chip active" data-mode="all">Ready + Mix</div>
                            <div class="cl-tag-chip" data-mode="looks">Ready looks</div>
                            <div class="cl-tag-chip" data-mode="custom">Mix from items</div>
                        </div>
                    </div>
                    <div class="cl-stylist-row">
                        <input type="text" id="cl-stylist-ooc" class="cl-input-field" placeholder="Optional wish (e.g. warm coat, dark colors, formal...)" autocomplete="off">
                    </div>
                    <button class="cl-btn" id="cl-stylist-run" style="margin-top:4px;"><i class="fa-solid fa-wand-magic-sparkles"></i> Pick outfits from catalog</button>
                    <div id="cl-stylist-status" class="cl-stylist-status"></div>
                </div>

                <div class="cl-stylist-results" id="cl-stylist-results"></div>
            </div>
        </div>

        <!-- Custom Confirm Delete Modal -->
        <div id="cl-custom-confirm-modal" class="cl-modal-overlay" style="display:none;">
            <div class="cl-modal-box" style="max-width:300px; text-align:center;">
                <h3 style="margin-top:0; color:#E5E7EB; font-size:1.1em;">Confirm Deletion</h3>
                <p style="font-size:0.85em; color:#9CA3AF; margin-bottom:20px;">Are you sure you want to delete this item?</p>
                <div style="display:flex; justify-content:center; gap:10px;">
                    <button class="cl-btn cl-btn-secondary" id="cl-btn-cancel-delete" style="flex:1; margin:0; padding:10px;">Cancel</button>
                    <button class="cl-btn cl-card-btn-del" id="cl-btn-confirm-delete" style="flex:1; margin:0; padding:10px; color:#fff;"><i class="fa-solid fa-trash"></i> Delete</button>
                </div>
            </div>
        </div>

        <!-- Who will be in the preview -->
        <div id="cl-ref-picker-modal" class="cl-modal-overlay" style="display:none;">
            <div class="cl-modal-box cl-ref-box">
                <h3 style="margin:0 0 4px 0; color:#E5E7EB; font-size:1.1em;">Who will be in the preview?</h3>
                <div id="cl-ref-style-line" class="cl-ref-style-line"></div>
                <input type="text" id="cl-ref-search" class="cl-input-field" placeholder="Search by name or chat" autocomplete="off" style="margin-top:10px;">
                <div class="cl-ref-list" id="cl-ref-list"></div>
                <div style="display:flex; justify-content:center; gap:10px; margin-top:12px;">
                    <button class="cl-btn cl-btn-secondary" id="cl-btn-ref-cancel" style="flex:1; margin:0; padding:10px;">Cancel</button>
                    <button class="cl-btn" id="cl-btn-ref-none" style="flex:1; margin:0; padding:10px;"><i class="fa-solid fa-user-slash"></i> No reference</button>
                </div>
            </div>
        </div>

        <!-- An item sent over from the outfit catalog: whose wardrobe and which section -->
        <div id="cl-catalog-add-modal" class="cl-modal-overlay" style="display:none;">
            <div class="cl-modal-box cl-catalog-add-box">
                <h3 style="margin:0 0 10px 0; color:#E5E7EB; font-size:1.1em;">Add to Clothes</h3>
                <div class="cl-catalog-add-text" id="cl-catalog-add-text"></div>
                <span class="cl-label">Name</span>
                <input type="text" id="cl-catalog-add-name" class="cl-input-field" maxlength="80" autocomplete="off">
                <span class="cl-label">For</span>
                <div class="cl-catalog-add-chips" id="cl-catalog-add-who"></div>
                <span class="cl-label">Section</span>
                <div class="cl-catalog-add-chips" id="cl-catalog-add-sub"></div>
                <button class="cl-btn" id="cl-btn-catalog-add-preview" style="width:100%; margin:16px 0 0 0; padding:11px;"><i class="fa-solid fa-image"></i> Add + make preview</button>
                <div style="display:flex; justify-content:center; gap:10px; margin-top:10px;">
                    <button class="cl-btn cl-btn-secondary" id="cl-btn-catalog-add-cancel" style="flex:1; margin:0; padding:10px;">Cancel</button>
                    <button class="cl-btn cl-btn-secondary" id="cl-btn-catalog-add-ok" style="flex:1; margin:0; padding:10px;"><i class="fa-solid fa-plus"></i> Add only</button>
                </div>
            </div>
        </div>

        <!-- Full-screen preview viewer -->
        <div id="cl-image-viewer" style="display:none;">
            <div class="cl-viewer-stage" id="cl-viewer-stage">
                <img id="cl-viewer-img" alt="Preview" draggable="false" referrerpolicy="no-referrer">
            </div>
            <div class="cl-viewer-tools">
                <button class="cl-viewer-btn" id="cl-viewer-zoom-out" title="Zoom out"><i class="fa-solid fa-magnifying-glass-minus"></i></button>
                <button class="cl-viewer-btn" id="cl-viewer-reset" title="Fit to screen"><i class="fa-solid fa-expand"></i></button>
                <button class="cl-viewer-btn" id="cl-viewer-zoom-in" title="Zoom in"><i class="fa-solid fa-magnifying-glass-plus"></i></button>
            </div>
            <button class="cl-viewer-btn cl-viewer-close" id="cl-viewer-close" title="Close"><i class="fa-solid fa-xmark"></i></button>
        </div>
    </div>
    `).appendTo('body');

    bindEvents();
    bindImageViewer();
    bindCatalogAdd();
    clInitCustomSelects();
}

function clInitCustomSelects() {
    $('.cl-select-field').each(function() {
        const select = $(this);
        if (select.data('custom-select-init')) return;
        select.data('custom-select-init', true);

        const wrapper = $('<div class="cl-custom-select-wrapper"></div>');
        const display = $('<div class="cl-custom-select-display"></div>');
        const list = $('<div class="cl-custom-select-list"></div>');
        
        select.after(wrapper);
        wrapper.append(select).append(display).append(list);

        function updateDisplay() {
            const selectedOpt = select.find('option:selected');
            display.text(selectedOpt.text() || '');
            list.find('.cl-custom-select-option').removeClass('selected');
            list.find(`.cl-custom-select-option[data-val="${selectedOpt.val()}"]`).addClass('selected');
        }

        function updateList() {
            list.empty();
            select.find('option').each(function() {
                const opt = $(this);
                const item = $(`<div class="cl-custom-select-option" data-val="${opt.val()}">${opt.text()}</div>`);
                item.on('click', function(e) {
                    e.stopPropagation();
                    select.val(opt.val()).trigger('change');
                    wrapper.removeClass('open');
                    list.hide();
                });
                list.append(item);
            });
            updateDisplay();
        }

        updateList();

        const observer = new MutationObserver(() => updateList());
        observer.observe(select[0], { childList: true });

        select.on('change', updateDisplay);

        display.on('click', function(e) {
            e.stopPropagation();
            const isOpen = wrapper.hasClass('open');
            $('.cl-custom-select-wrapper').removeClass('open').find('.cl-custom-select-list').hide();
            if (!isOpen) {
                wrapper.addClass('open');
                list.show();
            }
        });
    });

    $(document).off('click.clcustomselect').on('click.clcustomselect', function() {
        $('.cl-custom-select-wrapper').removeClass('open').find('.cl-custom-select-list').hide();
    });
}

function applyTheme(theme) {
    if (!theme) theme = 'blue';
    $('html').attr('data-cl-theme', theme);
}

function escapeHtml(unsafe) {
    return (unsafe || "").toString()
         .replace(/&/g, "&amp;")
         .replace(/</g, "&lt;")
         .replace(/>/g, "&gt;")
         .replace(/"/g, "&quot;")
         .replace(/'/g, "&#039;");
}

/** The user and the characters of the open chat, as the Clothes section's tabs. */
function getChatMembers() {
    const stContext = getContext();
    const userName = stContext.name1 || 'User';

    let members = [];
    if (stContext.groupId) {
        const group = stContext.groups.find(g => g.id === stContext.groupId);
        if (group && group.members) {
            members = group.members.map(avatar => {
                const char = stContext.characters.find(c => c.avatar === avatar);
                return char ? char.name : null;
            }).filter(Boolean);
        }
    } else {
        members = [stContext.name2 || 'Character'];
    }
    return { userName, members };
}

/** Does this tab belong to the entity? (attr, not .data(): jQuery turns "123" into a number) */
function tabIsEntity(el, entity) {
    return $(el).attr('data-entity') === String(entity);
}

function renderTabs() {
    if (npcSection) {
        renderNpcTabs();
        return;
    }

    const { userName, members } = getChatMembers();

    const $tabs = $('.cl-tabs');
    $tabs.empty();

    // User tab always first
    $tabs.append(`<div class="cl-tab-btn" data-entity="${escapeHtml(userName)}" data-type="user">${escapeHtml(userName)}</div>`);

    // Character tabs
    members.forEach(m => {
        $tabs.append(`<div class="cl-tab-btn" data-entity="${escapeHtml(m)}" data-type="char">${escapeHtml(m)}</div>`);
    });

    // Make sure we have a valid selection
    let found = false;
    $('.cl-tab-btn').each(function() {
        if (tabIsEntity(this, currentEntity)) found = true;
    });

    if (!found) {
        const fallback = members.length > 0 ? members[0] : userName;
        currentEntity = fallback;
        currentType = fallback === userName ? 'user' : 'char';
    }

    $('.cl-tab-btn').filter(function() { return tabIsEntity(this, currentEntity); }).addClass('active');

    $('.cl-tab-btn').off('click').on('click', function() {
        switchTab($(this).attr('data-entity'), $(this).attr('data-type'));
    });
}

function switchTab(entity, type) {
    if (entity !== undefined && entity !== null && type) {
        currentEntity = entity;
        currentType = type;
    }

    $('.cl-tab-btn').removeClass('active');
    $('.cl-tab-btn').filter(function() { return tabIsEntity(this, currentEntity); }).addClass('active');

    // An NPC's wardrobe is the NPC itself, so it has no folders to pick between
    currentFolder = npcSection ? 'All' : (currentEntity || 'Default');
    if (npcSection && currentEntity) {
        localStorage.setItem('clothes_npc_current', currentEntity);
    }

    if (currentView === 'settings') {
        currentView = 'gallery';
    }
    showView('gallery');
    renderGallery();
}

function showView(viewName) {
    currentView = viewName;
    $('.cl-view').removeClass('active');
    $(`#cl-view-${viewName}`).addClass('active');
    updateNpcBarVisibility();
}

// --- NPC SECTION ---
/** NPCs added by hand plus any name that only exists on an item, de-duplicated ignoring case. */
function getNpcNames() {
    const seen = new Set();
    const out = [];
    const add = (raw) => {
        const name = String(raw || '').trim();
        const key = name.toLowerCase();
        if (!name || seen.has(key)) return;
        seen.add(key);
        out.push(name);
    };
    (clothesState.npcs || []).forEach(add);
    clothesState.items.forEach(item => { if (item.type === 'npc') add(item.npc); });
    return out.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function npcItemCount(name) {
    return clothesState.items.filter(item => item.type === 'npc' && item.npc === name).length;
}

function updateNpcBarVisibility() {
    $('#cl-npc-bar').toggle(npcSection && currentView === 'gallery');
}

function renderNpcTabs() {
    const names = getNpcNames();
    const $tabs = $('.cl-tabs');
    $tabs.empty();

    if (names.length === 0) {
        $tabs.append('<div class="cl-tab-empty">No NPCs yet. Add one below.</div>');
    }
    names.forEach(n => {
        $tabs.append(`<div class="cl-tab-btn" data-entity="${escapeHtml(n)}" data-type="npc">${escapeHtml(n)}</div>`);
    });

    currentType = 'npc';
    if (!names.includes(currentEntity)) currentEntity = names[0] || '';

    $('.cl-tab-btn').filter(function() { return tabIsEntity(this, currentEntity); }).addClass('active');
    $('.cl-tab-btn').off('click').on('click', function() {
        switchTab($(this).attr('data-entity'), 'npc');
    });

    renderNpcSuggestions();
}

/** Names SillyImages already has references for, offered as one-tap NPCs. */
function renderNpcSuggestions() {
    const $box = $('#cl-npc-suggest');
    $box.empty();

    const stContext = getContext();
    const iig = stContext.extensionSettings?.[IIG_MODULE_NAME];
    if (!iig) return;

    const { userName, members } = getChatMembers();
    const taken = new Set([...getNpcNames(), userName, ...members].map(n => n.toLowerCase()));
    const needle = String($('#cl-npc-name-input').val() || '').trim().toLowerCase();

    collectKnownReferenceNames(iig, stContext)
        .filter(name => !taken.has(name.toLowerCase()) && (!needle || name.toLowerCase().includes(needle)))
        .forEach(name => {
            const $chip = $(`<div class="cl-suggested-tag" title="From SillyImages references">+ ${escapeHtml(name)}</div>`);
            $chip.on('click', () => addNpc(name));
            $box.append($chip);
        });
}

function addNpc(rawName) {
    const name = String(rawName || '').replace(/\s+/g, ' ').trim();
    if (!name) {
        toastr.warning('Type a name for the NPC first.');
        return;
    }

    const { userName, members } = getChatMembers();
    if ([userName, ...members].some(n => n.toLowerCase() === name.toLowerCase())) {
        toastr.warning(`"${name}" is in this chat. Use the Clothes section for them.`);
        return;
    }

    const existing = getNpcNames().find(n => n.toLowerCase() === name.toLowerCase());
    const finalName = existing || name;
    if (!existing) {
        clothesState.npcs.push(finalName);
        saveState();
    }

    $('#cl-npc-name-input').val('');
    currentEntity = finalName;
    renderTabs();
    switchTab(finalName, 'npc');
}

function removeCurrentNpc() {
    if (!currentEntity) {
        toastr.info('Pick an NPC first.');
        return;
    }
    const count = npcItemCount(currentEntity);
    if (count > 0) {
        toastr.warning(`${currentEntity} still has ${count} item${count === 1 ? '' : 's'}. Delete ${count === 1 ? 'it' : 'them'} first.`);
        return;
    }

    clothesState.npcs = clothesState.npcs.filter(n => n.toLowerCase() !== currentEntity.toLowerCase());
    saveState();
    localStorage.removeItem('clothes_npc_current');
    currentEntity = '';
    renderTabs();
    switchTab(currentEntity, 'npc');
}

// --- OUTFIT CATALOG ---
// Anya's catalog site, shown as is in a frame: pieces are browsed, combined and copied
// there. The wardrobe only opens it.
const DEFAULT_CATALOG_URL = 'https://ann22cadis.github.io/outfit-catalog/';
let catalogSection = false;

function getCatalogUrl() {
    const raw = String(clothesState.catalogUrl || '').trim();
    return raw || DEFAULT_CATALOG_URL;
}

/** Only an http(s) address goes into the frame. */
function safeCatalogUrl() {
    try {
        const url = new URL(getCatalogUrl());
        return /^https?:$/.test(url.protocol) ? url.href : '';
    } catch (e) {
        return '';
    }
}

function openCatalogView(forceReload) {
    const url = safeCatalogUrl();
    let frame = document.getElementById('cl-catalog-frame');
    $('#cl-catalog-empty').toggle(!url);
    // Loaded when the tab is first opened, not with the page: the site pulls in lots of pictures
    if (url && (forceReload || frame.dataset.src !== url)) {
        // A fresh frame each time: once a frame has landed on an error page, browsers may
        // keep refusing to navigate it, and Reload would show the same blank page
        const fresh = frame.cloneNode(false);
        fresh.removeAttribute('src');
        fresh.removeAttribute('srcdoc');
        fresh.removeAttribute('sandbox');
        fresh.dataset.src = url;
        frame.replaceWith(fresh);
        loadCatalogFrame(fresh, url);
        frame = fresh;
    }
    $(frame).toggle(!!url);
    showView('catalog');
}

// --- ITEMS SENT FROM THE CATALOG & PERSISTENT CATALOG STORAGE ---
// The catalog site lives on another origin, so we can't see its buttons. Two ways in:
// 1. Hooked: we download the page ourselves and show it with a small script of ours put
//    in first. That script catches the site's copying (clipboard.writeText and
//    execCommand('copy')) and posts the text here instead, AND provides a virtual
//    localStorage backed by a standalone file on the SillyTavern server
//    (`user/files/clothes_catalog_storage.json` — never touching settings.json or
//    tying state to one browser's cache). Needs a host with CORS (GitHub Pages has it).
// 2. Direct: if the page can't be downloaded (a local server without CORS), it opens
//    normally and we greet it; a site that knows the greeting posts items here itself.

const CATALOG_STORAGE_FILE = 'clothes_catalog_storage.json';
const CATALOG_STORAGE_URL = `/user/files/${CATALOG_STORAGE_FILE}`;
const CATALOG_STORAGE_MAX_KEYS = 200;
const CATALOG_STORAGE_MAX_BYTES = 512 * 1024;

let catalogStorageMap = {}; // key -> string value, persisted to user/files/clothes_catalog_storage.json
let catalogStorageDirty = false;
let catalogStorageSaveTimer = null;
let catalogStorageWritePromise = null;

function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

function safeInlineJson(obj) {
    return JSON.stringify(obj || {})
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function sanitizeCatalogStorageMap(raw) {
    const clean = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
    let count = 0;
    let totalLen = 0;
    for (const [k, v] of Object.entries(raw)) {
        if (count >= CATALOG_STORAGE_MAX_KEYS) break;
        if (typeof k !== 'string' || !k || typeof v !== 'string') continue;
        if (totalLen + k.length + v.length > CATALOG_STORAGE_MAX_BYTES) continue;
        clean[k] = v;
        count++;
        totalLen += k.length + v.length;
    }
    return clean;
}

/** Reads the catalog's saved storage from SillyTavern's server disk (`user/files/`). */
async function loadCatalogStorage() {
    await flushCatalogStorageSave();
    try {
        const res = await fetch(CATALOG_STORAGE_URL, { cache: 'no-store' });
        if (res.status === 404) {
            catalogStorageMap = {};
            return catalogStorageMap;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = await res.json();
        catalogStorageMap = sanitizeCatalogStorageMap(parsed);
        return catalogStorageMap;
    } catch (e) {
        console.warn(`${LOG_PREFIX} could not read ${CATALOG_STORAGE_FILE}:`, e);
        return catalogStorageMap;
    }
}

/** Persists `catalogStorageMap` to `user/files/clothes_catalog_storage.json` via `/api/files/upload`. */
async function writeCatalogStorageToServer() {
    if (!catalogStorageDirty) return;
    catalogStorageDirty = false;
    const payloadJson = JSON.stringify(sanitizeCatalogStorageMap(catalogStorageMap));
    if (payloadJson.length > CATALOG_STORAGE_MAX_BYTES) {
        console.warn(`${LOG_PREFIX} catalog storage exceeds ${CATALOG_STORAGE_MAX_BYTES} bytes, skipping save`);
        return;
    }
    try {
        const stContext = getContext();
        const headers = (stContext && typeof stContext.getRequestHeaders === 'function')
            ? stContext.getRequestHeaders()
            : { 'Content-Type': 'application/json' };
        const res = await fetch('/api/files/upload', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                name: CATALOG_STORAGE_FILE,
                data: utf8ToBase64(payloadJson),
            }),
        });
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            throw new Error(txt || `HTTP ${res.status}`);
        }
    } catch (e) {
        console.error(`${LOG_PREFIX} failed to save ${CATALOG_STORAGE_FILE}:`, e);
        catalogStorageDirty = true; // retry on next change or flush
    }
}

function scheduleCatalogStorageSave() {
    catalogStorageDirty = true;
    clearTimeout(catalogStorageSaveTimer);
    catalogStorageSaveTimer = setTimeout(() => {
        catalogStorageSaveTimer = null;
        flushCatalogStorageSave();
    }, 350);
}

async function flushCatalogStorageSave() {
    if (catalogStorageSaveTimer) {
        clearTimeout(catalogStorageSaveTimer);
        catalogStorageSaveTimer = null;
    }
    if (catalogStorageWritePromise) {
        await catalogStorageWritePromise;
    }
    if (!catalogStorageDirty) return;
    catalogStorageWritePromise = writeCatalogStorageToServer().finally(() => {
        catalogStorageWritePromise = null;
    });
    await catalogStorageWritePromise;
    // If another write arrived while we were uploading, flush it too
    if (catalogStorageDirty) {
        await flushCatalogStorageSave();
    }
}

function handleCatalogStorageMessage(data) {
    if (data.type === 'storage-set') {
        const k = typeof data.key === 'string' ? data.key : '';
        const v = typeof data.value === 'string' ? data.value : null;
        if (!k || v === null) return;
        const keys = Object.keys(catalogStorageMap);
        if (!Object.prototype.hasOwnProperty.call(catalogStorageMap, k) && keys.length >= CATALOG_STORAGE_MAX_KEYS) return;
        const next = { ...catalogStorageMap, [k]: v };
        if (JSON.stringify(next).length > CATALOG_STORAGE_MAX_BYTES) return;
        catalogStorageMap[k] = v;
        scheduleCatalogStorageSave();
    } else if (data.type === 'storage-remove') {
        const k = typeof data.key === 'string' ? data.key : '';
        if (k && Object.prototype.hasOwnProperty.call(catalogStorageMap, k)) {
            delete catalogStorageMap[k];
            scheduleCatalogStorageSave();
        }
    } else if (data.type === 'storage-clear') {
        if (Object.keys(catalogStorageMap).length > 0) {
            catalogStorageMap = {};
            scheduleCatalogStorageSave();
        }
    }
}

// No allow-same-origin: the hooked page runs as an opaque origin, so it can't reach the
// tavern. Its localStorage is shimmed here and synced to user/files/clothes_catalog_storage.json.
const CATALOG_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads';

function buildCatalogHook(initialStorage) {
    const seedJson = safeInlineJson(initialStorage);
    return `<script>(function () {
  function post(msg) {
    try { parent.postMessage(Object.assign({ source: 'outfit-catalog' }, msg), '*'); } catch (e) {}
  }
  function send(text) {
    text = String(text == null ? '' : text);
    if (text.trim()) post({ type: 'add-to-wardrobe', text: text, title: '', categories: [] });
  }
  try {
    var seed = ${seedJson};
    var mem = Object.create(null);
    Object.keys(seed).forEach(function (k) { mem[k] = String(seed[k]); });
    var reserved = { getItem: 1, setItem: 1, removeItem: 1, clear: 1, key: 1, length: 1 };
    var api = {
      getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; },
      setItem: function (k, v) {
        k = String(k); v = String(v);
        mem[k] = v;
        post({ type: 'storage-set', key: k, value: v });
      },
      removeItem: function (k) {
        k = String(k);
        if (Object.prototype.hasOwnProperty.call(mem, k)) {
          delete mem[k];
          post({ type: 'storage-remove', key: k });
        }
      },
      clear: function () {
        mem = Object.create(null);
        post({ type: 'storage-clear' });
      },
      key: function (i) {
        var ks = Object.keys(mem);
        return i >= 0 && i < ks.length ? ks[i] : null;
      }
    };
    Object.defineProperty(api, 'length', {
      get: function () { return Object.keys(mem).length; },
      enumerable: false,
      configurable: true
    });
    var storageObj = typeof Proxy === 'function' ? new Proxy(api, {
      get: function (target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(mem, prop)) return mem[prop];
        return undefined;
      },
      set: function (target, prop, value) {
        if (typeof prop === 'string' && !reserved[prop]) { api.setItem(prop, value); return true; }
        return false;
      },
      deleteProperty: function (target, prop) {
        if (typeof prop === 'string' && !reserved[prop]) { api.removeItem(prop); return true; }
        return false;
      },
      has: function (target, prop) {
        return (prop in target) || (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(mem, prop));
      },
      ownKeys: function () { return Object.keys(mem); },
      getOwnPropertyDescriptor: function (target, prop) {
        if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(mem, prop)) {
          return { enumerable: true, configurable: true, writable: true, value: mem[prop] };
        }
        return undefined;
      }
    }) : api;
    Object.defineProperty(window, 'localStorage', { value: storageObj, configurable: true, enumerable: true });
  } catch (e) {}
  try {
    var fake = {
      writeText: function (t) { send(t); return Promise.resolve(); },
      readText: function () { return Promise.resolve(''); },
      write: function () { return Promise.reject(new Error('Not available in the wardrobe')); },
      read: function () { return Promise.reject(new Error('Not available in the wardrobe')); }
    };
    Object.defineProperty(navigator, 'clipboard', { value: fake, configurable: true });
  } catch (e) {}
  var exec = document.execCommand;
  document.execCommand = function (cmd) {
    if (String(cmd).toLowerCase() === 'copy') {
      var a = document.activeElement, s = '';
      if (a && typeof a.value === 'string' && typeof a.selectionStart === 'number') s = a.value.substring(a.selectionStart, a.selectionEnd);
      if (!s) s = String(window.getSelection ? getSelection() : '');
      send(s);
      return true;
    }
    return exec.apply(document, arguments);
  };
})();<\/script>`;
}

/** The page with our <base> (so its own files still load from its host) and hook put first. */
function injectCatalogHook(html, baseUrl, initialStorage) {
    const head = `<base href="${escapeHtml(baseUrl)}">${buildCatalogHook(initialStorage)}`;
    const m = html.match(/<head[^>]*>/i);
    return m ? html.replace(m[0], m[0] + head) : head + html;
}

async function loadCatalogFrame(frame, url) {
    const storagePromise = loadCatalogStorage();
    try {
        const [res, initialStorage] = await Promise.all([
            fetch(url, { cache: 'no-cache' }),
            storagePromise,
        ]);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const html = await res.text();
        if (frame.dataset.src !== url || !frame.isConnected) return; // replaced meanwhile
        frame.setAttribute('sandbox', CATALOG_SANDBOX);
        frame.dataset.mode = 'hooked';
        frame.srcdoc = injectCatalogHook(html, res.url || url, initialStorage);
    } catch (e) {
        await storagePromise;
        if (frame.dataset.src !== url || !frame.isConnected) return;
        console.info(`${LOG_PREFIX} catalog can't be downloaded (${e.message}); opening it directly`);
        frame.dataset.mode = 'direct';
        // Tell the site it is inside the wardrobe, so its copy buttons send items here
        frame.addEventListener('load', () => greetCatalog(frame, url));
        frame.src = url;
    }
}
const CATALOG_SUBCATEGORY = { hair: 'hairstyle', makeup: 'makeup', jewelry: 'accessory', accessory: 'accessory', bag: 'accessory', headwear: 'accessory' };
const CATALOG_TEXT_LIMIT = 20000;
let catalogPending = null; // { text, who: {entity, type}, sub }

function greetCatalog(frame, url) {
    try {
        frame.contentWindow.postMessage({ source: 'clothes-wardrobe', type: 'hello', version: 1 }, new URL(url).origin);
    } catch (e) {
        console.warn(`${LOG_PREFIX} could not greet the catalog:`, e);
    }
}

/** The catalog's categories, mapped to ours: all hair is a hairstyle, a mix is an outfit. */
function guessCatalogSubCategory(categories) {
    const mapped = (Array.isArray(categories) ? categories : []).map(c => CATALOG_SUBCATEGORY[c] || 'outfit');
    return mapped.length && mapped.every(m => m === mapped[0]) ? mapped[0] : 'outfit';
}

function onCatalogMessage(event) {
    const frame = document.getElementById('cl-catalog-frame');
    // Only the catalog frame we opened; any other window is ignored
    if (!frame || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (!data || data.source !== 'outfit-catalog') return;
    if (data.type === 'storage-set' || data.type === 'storage-remove' || data.type === 'storage-clear') {
        handleCatalogStorageMessage(data);
        return;
    }
    if (data.type !== 'add-to-wardrobe') return;
    const text = typeof data.text === 'string' ? data.text.trim().slice(0, CATALOG_TEXT_LIMIT) : '';
    if (!text) return;
    const title = typeof data.title === 'string' ? data.title.trim().slice(0, 80) : '';
    openCatalogAddModal(text, title, guessCatalogSubCategory(data.categories));
}

function catalogTargets() {
    const { userName, members } = getChatMembers();
    return [{ entity: userName, type: 'user' }, ...members.map(m => ({ entity: m, type: 'char' }))];
}

function openCatalogAddModal(text, title, sub) {
    const targets = catalogTargets();
    const last = localStorage.getItem('clothes_catalog_last_target') || '';
    const who = targets.find(t => `${t.type}:${t.entity}` === last) || targets[0];
    catalogPending = { text, who, sub };

    $('#cl-catalog-add-text').text(text);
    $('#cl-catalog-add-name').val(title);
    renderCatalogAddChips();
    $('#cl-catalog-add-modal').css('display', 'flex');
}

function renderCatalogAddChips() {
    const p = catalogPending;
    const $who = $('#cl-catalog-add-who').empty();
    catalogTargets().forEach(t => {
        const on = p.who && p.who.entity === t.entity && p.who.type === t.type;
        $('<div class="cl-tag-chip">')
            .toggleClass('active', on)
            .append($('<i>').addClass(t.type === 'user' ? 'fa-solid fa-user' : 'fa-solid fa-masks-theater'), document.createTextNode(' ' + t.entity))
            .on('click', () => { p.who = t; renderCatalogAddChips(); })
            .appendTo($who);
    });
    const $sub = $('#cl-catalog-add-sub').empty();
    const subNames = { outfit: 'Outfit', hairstyle: 'Hairstyle', accessory: 'Accessories', makeup: 'Makeup' };
    Object.entries(subNames).forEach(([key, label]) => {
        $('<div class="cl-tag-chip">').toggleClass('active', p.sub === key).text(label)
            .on('click', () => { p.sub = key; renderCatalogAddChips(); })
            .appendTo($sub);
    });
}

function closeCatalogAddModal() {
    $('#cl-catalog-add-modal').hide();
    catalogPending = null;
}

/** Opens a wardrobe card in the editor, leaving the catalog page loaded behind it. */
function openWardrobeItem(entity, type, itemId) {
    $('.cl-mode-btn[data-mode="clothes"]').trigger('click');
    switchTab(entity, type);
    openEditView(itemId);
}

/**
 * Creates the card the same way the editor does for a new item. With makePreview it
 * opens the card and starts the preview right away; otherwise it stays in the catalog.
 */
function confirmCatalogAdd(makePreview = false) {
    const p = catalogPending;
    if (!p || !p.who) return;
    const { entity, type } = p.who;
    const subNames = { outfit: 'Outfit', hairstyle: 'Hairstyle', accessory: 'Accessory', makeup: 'Makeup' };
    const count = clothesState.items.filter(i => i.type === type && i.category === 'clothes' && (i.subCategory || 'outfit') === p.sub).length;
    const name = String($('#cl-catalog-add-name').val() || '').trim() || `${subNames[p.sub]} ${count + 1}`;

    const newItem = {
        id: generateId(),
        category: 'clothes',
        type: type,
        folder: entity,
        subCategory: p.sub,
        name: name,
        description: p.text,
        images: [],
        imageBase64: '',
        tags: [],
    };
    clothesState.items.push(newItem);
    // Like a new item made in the editor: worn right away if that slot is empty
    const activeItems = getActiveItems('clothes');
    if (!activeItems[entity] || !activeItems[entity][p.sub]) {
        setActiveItem(entity, newItem.id, 'clothes', p.sub);
    }
    saveState();
    updateSTScriptVariables();
    updateContext();
    updateStorageStatus();
    localStorage.setItem('clothes_catalog_last_target', `${type}:${entity}`);
    closeCatalogAddModal();

    if (makePreview) {
        openWardrobeItem(entity, type, newItem.id);
        generatePreviewForCurrentEdit();
        return;
    }
    toastr.success(`Tap to open it.`, `"${name}" added to ${entity}`, {
        timeOut: 7000,
        extendedTimeOut: 3000,
        onclick: () => openWardrobeItem(entity, type, newItem.id),
    });
}

function bindCatalogAdd() {
    window.addEventListener('message', onCatalogMessage);
    window.addEventListener('pagehide', () => { flushCatalogStorageSave(); });
    $('#cl-btn-catalog-add-cancel').on('click', closeCatalogAddModal);
    $('#cl-btn-catalog-add-ok').on('click', () => confirmCatalogAdd(false));
    $('#cl-btn-catalog-add-preview').on('click', () => confirmCatalogAdd(true));
    $('#cl-catalog-add-name').on('keydown', (e) => { if (e.key === 'Enter') confirmCatalogAdd(true); });
}

/** The catalog has no characters or items of ours: hide their tabs and buttons there. */
function updateSectionChrome() {
    $('.cl-tabs').toggle(!catalogSection);
    $('#cl-btn-search, #cl-btn-filter-active, #cl-btn-sort, #cl-btn-clear-all').toggle(!catalogSection);
    $('#cl-btn-catalog-open, #cl-btn-catalog-reload').toggle(catalogSection);
    $('#cl-btn-catalog-stylist').toggle(catalogSection || currentMode === 'clothes');
    fitHeader();
}

/**
 * Switches between the Clothes, Locations and NPC sections. Clothes and NPC share
 * the same data and screens; NPC just scopes it to one NPC instead of the chat's
 * user and characters.
 */
function applySection(section) {
    const wasNpc = npcSection;
    npcSection = section === 'npc';
    currentMode = npcSection ? 'clothes' : section;

    if (npcSection && !wasNpc) {
        savedChatEntity = { entity: currentEntity, type: currentType };
    }

    if (npcSection) {
        const names = getNpcNames();
        const remembered = localStorage.getItem('clothes_npc_current');
        currentEntity = names.includes(remembered) ? remembered : (names[0] || '');
        currentType = 'npc';
    } else if (wasNpc) {
        // Back to a chat character; renderTabs corrects it if they are gone
        currentEntity = savedChatEntity ? savedChatEntity.entity : '';
        currentType = savedChatEntity ? savedChatEntity.type : 'char';
        savedChatEntity = null;
    }

    if (currentMode === 'location') {
        $('#cl-edit-label-name').text('Name');
        $('#cl-edit-label-desc').text('Location Description (Context)');
        $('#cl-folder-select option[value="All"]').text('All Locations');
        $('#cl-subcategory-wrapper').hide();
        $('#cl-edit-subcategory-wrapper').hide();
        $('#cl-btn-suggest-edit').hide();
        $('#cl-variations-block').hide();
        $('#cl-btn-catalog-stylist').hide();
    } else {
        $('#cl-edit-label-name').text('Name');
        $('#cl-edit-label-desc').text('Outfit Description (Context)');
        $('#cl-folder-select option[value="All"]').text('All Outfits');
        $('#cl-subcategory-wrapper').show();
        $('#cl-edit-subcategory-wrapper').show();
        $('#cl-btn-suggest-edit').show();
        $('#cl-variations-block').show();
        $('#cl-btn-catalog-stylist').show();
    }

    renderTabs();
    switchTab(currentEntity, currentType); // Re-renders the gallery for the current tab and section
}

function bindEvents() {
    // Mode Switcher
    $(document).on('click', '.cl-mode-btn', function() {
        $('.cl-mode-btn').removeClass('active');
        $(this).addClass('active');
        const mode = $(this).data('mode');
        catalogSection = mode === 'catalog';
        updateSectionChrome();
        if (catalogSection) {
            openCatalogView();
            return;
        }
        applySection(mode);
    });

    $('#cl-btn-catalog-open').on('click', () => {
        const url = safeCatalogUrl();
        if (url) window.open(url, '_blank', 'noopener');
    });
    $('#cl-btn-catalog-reload').on('click', () => openCatalogView(true));

    $('#cl-setting-catalog-url').on('change', function() {
        clothesState.catalogUrl = String($(this).val() || '').trim();
        saveState();
    });

    // NPC picker
    $('#cl-btn-npc-add').on('click', () => addNpc($('#cl-npc-name-input').val()));
    $('#cl-btn-npc-remove').on('click', removeCurrentNpc);
    $('#cl-npc-name-input').on('keypress', function(e) {
        if (e.which === 13) {
            e.preventDefault();
            addNpc($(this).val());
        }
    });
    $('#cl-npc-name-input').on('input', renderNpcSuggestions);

    $('#cl-btn-search').on('click', () => {
        const opening = !$('#cl-search-bar').is(':visible');
        if (opening && currentView !== 'gallery') return; // the bar lives above the gallery
        setSearchOpen(opening);
    });
    let searchTimer = null;
    $('#cl-search-input').on('input', function() {
        searchQuery = $(this).val();
        updateSearchButton();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(renderGallery, 150);
    });
    $('#cl-search-input').on('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setSearchOpen(false);
        }
    });
    $('#cl-search-clear').on('click', () => {
        if (searchQuery) {
            searchQuery = '';
            $('#cl-search-input').val('').trigger('focus');
            updateSearchButton();
            renderGallery();
        } else {
            setSearchOpen(false);
        }
    });

    // Header dropdown menu
    $('#cl-btn-header-menu').on('click', function(e) {
        e.stopPropagation();
        $('#cl-header-menu-list').toggle();
    });
    $('#cl-header-menu-list').on('click', '.cl-header-menu-item', function() {
        $('#cl-header-menu-list').hide();
    });
    $(document).off('click.clheadermenu').on('click.clheadermenu', function(e) {
        if (!$(e.target).closest('#cl-header-menu-wrap').length) {
            $('#cl-header-menu-list').hide();
        }
    });

    $('#cl-btn-filter-active').on('click', function() {
        filterActiveOnly = !filterActiveOnly;
        const $icon = $(this).find('i');
        if (filterActiveOnly) {
            $icon.removeClass('fa-eye-slash').addClass('fa-eye');
            $(this).addClass('is-active');
        } else {
            $icon.removeClass('fa-eye').addClass('fa-eye-slash');
            $(this).removeClass('is-active');
        }
        updateHeaderMenuIndicator();
        renderGallery();
    });

    $('#cl-btn-sort').on('click', function() {
        localStorage.setItem('clothes_sort', getSortOrder() === 'newest' ? 'oldest' : 'newest');
        updateSortButton();
        renderGallery();
    });

    $('#cl-btn-clear-all').on('click', async () => {
        const stContext = getContext();
        if (stContext && stContext.chatMetadata && stContext.chatMetadata[currentMode]) {
            stContext.chatMetadata[currentMode].entities = {};
            if (typeof stContext.saveMetadataDebounced === 'function') stContext.saveMetadataDebounced();
        } else {
            clothesState[`activeEntities_${currentMode}`] = {};
            saveState();
        }
        updateContext();
        updateSTScriptVariables();
        renderGallery();
        toastr.success(`All ${currentMode === 'location' ? 'locations' : 'outfits'} unequipped for this chat`);
    });

    $('#cl-btn-close').on('click', () => {
        hideModalFromTop();
        flushCatalogStorageSave();
        saveState();
        updateContext();
    });
    $('#cl-btn-settings').on('click', function() {
        $('.cl-tab-btn').removeClass('active'); // Settings is outside tabs
        showView('settings');
        loadProfiles();
        updateStorageStatus();
        updatePreviewStatus();
    });

    // Preview generation
    $('#cl-btn-gen-preview').on('click', generatePreviewForCurrentEdit);
    $('#cl-btn-remove-preview').on('click', removeItemPreview);

    $('#cl-setting-preview-cat').on('change', loadPreviewTemplateEditor);
    let previewTemplateTimer = null;
    $('#cl-setting-preview-template').on('input', function() {
        // Category and text are read now: the picker may change before the save fires
        const category = getPreviewCategory();
        const text = $(this).val();
        clearTimeout(previewTemplateTimer);
        previewTemplateTimer = setTimeout(() => setPreviewTemplate(category, text), 400);
    });
    $('#cl-btn-preview-reset').on('click', function() {
        clearTimeout(previewTemplateTimer); // a pending edit must not undo the reset
        setPreviewTemplate(getPreviewCategory(), '');
        loadPreviewTemplateEditor();
        toastr.success('Prompt reset to default.');
    });

    $('#cl-btn-migrate-images').on('click', async function() {
        const $btn = $(this);
        if ($btn.prop('disabled')) return;

        const pending = getInlineImageStats();
        if (pending.count === 0) {
            toastr.info('All images are already on disk.');
            updateStorageStatus();
            return;
        }

        const oldHtml = $btn.html();
        $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Moving...');
        $('#cl-storage-status').text(`Moving 0 / ${pending.count}...`);

        try {
            const result = await migrateImagesToDisk((done, total) => {
                $('#cl-storage-status').text(`Moving ${done} / ${total}...`);
            });

            if (result.failed > 0) {
                toastr.warning(`Moved ${result.moved} image(s), ${result.failed} failed and stayed embedded. Check the console.`);
            } else {
                toastr.success(`Moved ${result.moved} image(s) to disk, freeing about ${formatBytes(result.freed)}.`);
            }
        } catch (e) {
            console.error(LOG_PREFIX, e);
            toastr.error('Could not move images: ' + e.message);
        } finally {
            $btn.prop('disabled', false).html(oldHtml);
            updateStorageStatus();
        }
    });

    $('#cl-setting-theme').on('change', function() {
        const t = $(this).val();
        localStorage.setItem('clothes_theme', t);
        applyTheme(t);
    });

    $('#cl-setting-prompt').on('change', function() {
        localStorage.setItem('clothes_prompt', $(this).val());
    });
    $('#cl-setting-loc-prompt').on('change', function() {
        localStorage.setItem('location_prompt', $(this).val());
    });

    $('#cl-setting-grid').on('change', function() {
        const val = $(this).val();
        localStorage.setItem('clothes_grid', val);
        renderGallery();
    });

    $('#cl-setting-depth').on('input change', function() {
        localStorage.setItem('clothes_depth', $(this).val());
        updateContext();
    });
    $('#cl-setting-loc-depth').on('input change', function() {
        localStorage.setItem('location_depth', $(this).val());
        updateContext();
    });

    $('#cl-setting-max-tokens').on('input change', function() {
        localStorage.setItem('clothes_max_tokens', $(this).val());
    });
    $('#cl-setting-loc-max-tokens').on('input change', function() {
        localStorage.setItem('location_max_tokens', $(this).val());
    });

    $('#cl-setting-loc-inject').on('change', function() {
        localStorage.setItem('location_inject_mode', $(this).val());
        updateContext();
    });

    $('#cl-folder-select').on('change', function() {
        currentFolder = $(this).val();
        setActiveTagFilter(currentEntity, null, currentMode);
        renderGallery();
    });

    $('#cl-subcategory-select').on('change', function() {
        currentSubCategory = $(this).val();
        setActiveTagFilter(currentEntity, null, currentMode);
        renderGallery();
    });

    $('#cl-btn-back-gallery').on('click', () => {
        showView('gallery');
        renderGallery();
    });

    $('#cl-btn-save-edit').on('click', async function() {
        const $btn = $(this);
        if ($btn.prop('disabled')) return;
        const oldHtml = $btn.html();
        $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Saving...');
        try {
            await saveCurrentEdit();
            toastr.success("Outfit saved!");
            showView('gallery');
            renderGallery();
        } catch (e) {
            console.error(LOG_PREFIX, e);
            toastr.error("Failed to save: " + e.message);
        } finally {
            $btn.prop('disabled', false).html(oldHtml);
        }
    });

    $('#cl-btn-save-settings').on('click', () => {
        toastr.success("Settings saved!");
    });

    $('#cl-tags-input-edit').on('keypress', function(e) {
        if (e.which === 13) { // Enter
            e.preventDefault();
            addTagFromInput();
        }
    });

    $('#cl-btn-add-tag').on('click', (e) => {
        e.preventDefault();
        addTagFromInput();
    });

    function addTagFromInput() {
        const val = $('#cl-tags-input-edit').val().trim();
        if (val) {
            const newTags = val.split(',').map(t => t.trim()).filter(t => t);
            newTags.forEach(t => {
                if (!editingItemTags.includes(t)) editingItemTags.push(t);
            });
            renderEditTags();
            $('#cl-tags-input-edit').val('');
        }
    }

    // Settings
    // Per device on purpose: a phone wants this on, a desktop usually does not
    $('#cl-setting-fullscreen').on('change', function() {
        const on = $(this).is(':checked');
        localStorage.setItem('clothes_fullscreen', on ? 'true' : 'false');
        applyFullscreen(on);
    });

    $('#cl-setting-multi-tag').on('change', function() {
        const isChecked = $(this).is(':checked');
        localStorage.setItem('clothes_multi_tag', isChecked ? 'true' : 'false');
        // Turning it off collapses any existing multi-selection down to one tag
        if (!isChecked) {
            const existing = getActiveTagFilter(currentEntity, currentMode);
            if (existing.length > 1) setActiveTagFilter(currentEntity, existing.slice(0, 1), currentMode);
        }
        renderGallery();
    });

    $('#cl-setting-quick-icon').on('change', function() {
        const mode = $(this).val() || 'off';
        localStorage.setItem('clothes_quick_icon_mode', mode);
        // Keep the legacy key in sync so older/other code paths still read something sane
        localStorage.setItem('clothes_quick_icon', mode === 'off' ? 'false' : 'true');
        applyQuickAccessMode(mode);
    });

    // Multi-image uploader logic
    let editImages = window._clEditImages || []; // up to 4 base64 strings
    let pendingSlotIndex = -1; // which slot triggered the file picker

    // Bridge: openEditView sets window._clEditImages, then triggers cl-render-slots
    $(document).on('cl-render-slots', () => {
        editImages = window._clEditImages || [];
        renderImageSlots();
    });
    // Also keep window._clEditImages in sync when editImages changes locally
    function syncEditImages() {
        window._clEditImages = editImages;
    }

    function renderImageSlots() {
        const $grid = $('#cl-multi-image-grid');
        $grid.empty();

        // Always render exactly 4 fixed slots
        for (let i = 0; i < 4; i++) {
            const src = editImages[i] || '';
            const hasImage = !!src;
            const $slot = $(`
                <div class="cl-img-slot ${hasImage ? 'has-image' : ''}" data-slot="${i}">
                    ${hasImage ? `<img src="${src}" class="cl-slot-preview">` : '<i class="fa-solid fa-plus"></i>'}
                    ${hasImage ? '<div class="cl-slot-clear" title="Remove"><i class="fa-solid fa-xmark"></i></div>' : ''}
                </div>
            `);
            $grid.append($slot);
        }
    }

    $(document).on('click', '.cl-img-slot', function(e) {
        if ($(e.target).closest('.cl-slot-clear').length) return;
        pendingSlotIndex = parseInt($(this).attr('data-slot'), 10);
        $('#cl-file-edit').trigger('click');
    });

    $(document).on('click', '.cl-slot-clear', function(e) {
        e.stopPropagation();
        const idx = parseInt($(this).closest('.cl-img-slot').attr('data-slot'), 10);
        editImages.splice(idx, 1);
        syncEditImages();
        renderImageSlots();
    });

    $('#cl-file-edit').on('change', async function(e) {
        const files = Array.from(e.target.files || []);
        if (!files.length) return;

        // If clicking on a filled slot, replace just that one image
        if (pendingSlotIndex >= 0 && pendingSlotIndex < editImages.length && files.length === 1) {
            const reader = new FileReader();
            reader.onload = async (event) => {
                let result = event.target.result;
                try { result = await compressImage(result, 800, 800, 0.7); } catch(err) {}
                editImages[pendingSlotIndex] = result;
                pendingSlotIndex = -1;
                syncEditImages();
                renderImageSlots();
            };
            reader.readAsDataURL(files[0]);
        } else {
            // Batch fill: start from pendingSlotIndex (or first empty slot)
            let startIdx = (pendingSlotIndex >= 0 && pendingSlotIndex < 4) ? pendingSlotIndex : editImages.length;
            for (const file of files) {
                if (startIdx >= 4) break; // max 4
                const dataUrl = await new Promise(resolve => {
                    const r = new FileReader();
                    r.onload = (ev) => resolve(ev.target.result);
                    r.readAsDataURL(file);
                });
                let compressed = dataUrl;
                try { compressed = await compressImage(dataUrl, 800, 800, 0.7); } catch(err) {}
                if (startIdx < editImages.length) {
                    editImages[startIdx] = compressed;
                } else {
                    editImages.push(compressed);
                }
                startIdx++;
            }
            pendingSlotIndex = -1;
            syncEditImages();
            renderImageSlots();
        }
        $(this).val('');
    });

    const OOC_META = {
        describe: { btn: '#cl-btn-describe-edit', title: 'Describe with AI', placeholder: "E.g., It's a cyberpunk style, focus on neon colors...", run: () => describeImageEdit() },
        suggest: { btn: '#cl-btn-suggest-edit', title: 'Suggest outfit from RP', placeholder: "E.g., Something formal for a gala, dark colors...", run: () => suggestOutfitEdit() },
        variations: { btn: '#cl-btn-gen-variations', title: 'Auto-split variations', placeholder: "E.g., Only remove jacket and shoes, or progressive undressing...", run: () => generateVariationsWithAI() },
    };

    function openOOCModal(target = 'describe') {
        oocModalTarget = OOC_META[target] ? target : 'describe';
        const meta = OOC_META[oocModalTarget];
        const existingOOC = $(meta.btn).data('ooc') || '';
        $('#cl-custom-prompt-title').text(meta.title);
        $('#cl-custom-ooc-input').attr('placeholder', meta.placeholder).val(existingOOC);
        $('#cl-custom-prompt-modal').css('display', 'flex');
        $('#cl-custom-ooc-input').focus();
    }

    $('#cl-btn-cancel-ooc').on('click', () => {
        $('#cl-custom-prompt-modal').hide();
    });

    $('#cl-btn-generate-ooc').on('click', () => {
        const meta = OOC_META[oocModalTarget] || OOC_META.describe;
        const ooc = $('#cl-custom-ooc-input').val();
        $(meta.btn).data('ooc', ooc);
        $('#cl-custom-prompt-modal').hide();
        meta.run();
    });

    $('#cl-btn-cancel-delete').on('click', () => {
        $('#cl-custom-confirm-modal').hide();
        itemToDeleteId = null;
    });

    $('#cl-btn-confirm-delete').on('click', () => {
        if (!itemToDeleteId) return;
        const item = clothesState.items.find(i => i.id === itemToDeleteId);
        if (!item) {
            $('#cl-custom-confirm-modal').hide();
            return;
        }
        
        const activeItems = getActiveItems(currentMode);
        Object.keys(activeItems).forEach(entity => {
            if (currentMode === 'clothes') {
                const subCat = item.subCategory || 'outfit';
                if (activeItems[entity] && parseActiveId(activeItems[entity][subCat]).itemId === item.id) {
                    setActiveItem(entity, null, currentMode, subCat);
                }
            } else {
                if (activeItems[entity] === item.id) setActiveItem(entity, null, currentMode);
            }
        });
        
        const varPreviews = getItemVariations(item).map(v => v.preview).filter(Boolean);
        const orphanedImages = [...getItemImages(item), ...(item.preview ? [item.preview] : []), ...varPreviews];

        clothesState.items = clothesState.items.filter(i => i.id !== item.id);
        orphanedImages.forEach(src => { clDeleteImageFile(src); });
        saveState();
        updateSTScriptVariables();
        updateContext();
        renderGallery();
        $('#cl-custom-confirm-modal').hide();
        itemToDeleteId = null;
    });

    function bindLongPressOOC(selector, target, onClick) {
        let isLongPress = false;
        let pressTimer = null;
        $(selector).on('mousedown touchstart', function(e) {
            if (e.which === 3) return;
            isLongPress = false;
            pressTimer = setTimeout(() => {
                isLongPress = true;
                pressTimer = null;
                openOOCModal(target);
            }, 600);
        }).on('mouseup touchend mouseleave', function() {
            if (pressTimer) {
                clearTimeout(pressTimer);
                pressTimer = null;
            }
        }).on('click', function(e) {
            if (isLongPress) {
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            onClick();
        }).on('contextmenu', function(e) {
            e.preventDefault();
            openOOCModal(target);
        });
    }

    bindLongPressOOC('#cl-btn-describe-edit', 'describe', () => describeImageEdit());
    bindLongPressOOC('#cl-btn-suggest-edit', 'suggest', () => suggestOutfitEdit());
    bindLongPressOOC('#cl-btn-gen-variations', 'variations', () => generateVariationsWithAI());

    $('#cl-btn-add-variation').on('click', addManualVariation);
    $('#cl-btn-gen-all-var-previews').on('click', generateAllVariationPreviews);

    // Variation stack picker modal events
    $('#cl-var-picker-close, #cl-var-picker-done').on('click', closeVariationPicker);
    $('#cl-variation-picker-modal').on('click', function(e) {
        if (e.target === this) closeVariationPicker();
    });

    // Catalog AI Stylist modal events
    $('#cl-btn-catalog-stylist').on('click', openCatalogStylistModal);
    $('#cl-stylist-close').on('click', closeCatalogStylistModal);
    $('#cl-catalog-stylist-modal').on('click', function(e) {
        if (e.target === this) closeCatalogStylistModal();
    });
    $('#cl-stylist-reload').on('click', () => runCatalogStylistLoadOnly(true));
    $('#cl-stylist-run').on('click', () => runCatalogStylist());
    $('#cl-stylist-ooc').on('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            runCatalogStylist();
        }
    });
    $('#cl-stylist-mode').on('click', '.cl-tag-chip', function() {
        $('#cl-stylist-mode .cl-tag-chip').removeClass('active');
        $(this).addClass('active');
        stylistState.mode = $(this).attr('data-mode') || 'all';
    });

    // API Profiles events
    $('#cl-api-profile-select').on('change', function() {
        activeProfileName = $(this).val();
        localStorage.setItem('clothes_active_profile_name', activeProfileName);
    });

    $('#cl-btn-sync-profiles').on('click', () => {
        loadProfiles();
        toastr.success('Profiles synchronized!');
    });

    $('#cl-btn-test-profile').on('click', async () => {
        const oldText = $('#cl-btn-test-profile').text();
        $('#cl-btn-test-profile').text('⏳').prop('disabled', true);
        $('#cl-api-status').text('Testing...');
        try {
            await testAPIProfile();
            $('#cl-api-status').text('Connection successful!').css('color', 'var(--cl-accent)');
        } catch (e) {
            $('#cl-api-status').text('Connection failed: ' + e.message).css('color', '#ef4444');
        } finally {
            $('#cl-btn-test-profile').text(oldText).prop('disabled', false);
        }
    });
}

// --- RENAMED CHARACTERS AND PERSONAS ---
// Items are filed under a character's or persona's name (item.folder), and what someone
// wears in a chat is keyed by that name too. When the name changes, both must follow,
// or the wardrobe looks empty under the new name and the old one lingers.

/** Names that exist right now: characters for 'char', personas for 'user'. */
function getExistingNames(type) {
    const stContext = getContext();
    if (type === 'user') {
        const personas = Object.values(stContext.powerUserSettings?.personas || {});
        return new Set([...personas, stContext.name1].filter(Boolean));
    }
    return new Set((stContext.characters || []).map(c => c && c.name).filter(Boolean));
}

/** Folders of this type whose name belongs to nobody any more, with how many items each holds. */
function getMissingFolders(type) {
    const existing = getExistingNames(type);
    const counts = new Map();
    clothesState.items.forEach(item => {
        if (item.type !== type || !item.folder || item.folder === 'Default' || existing.has(item.folder)) return;
        counts.set(item.folder, (counts.get(item.folder) || 0) + 1);
    });
    return counts;
}

/** Moves what someone wears in the open chat, and their tag filter, to a new name. */
function moveEntityState(oldName, newName) {
    const stContext = getContext();
    const inChat = !!(stContext && stContext.chatMetadata);
    let changed = false;

    ['clothes', 'location'].forEach(mode => {
        const entities = getActiveItems(mode);
        if (entities[oldName] !== undefined) {
            if (mode === 'clothes') {
                // Slots the new name already fills are kept; the rest come over
                entities[newName] = { ...(entities[oldName] || {}), ...(entities[newName] || {}) };
            } else if (!entities[newName]) {
                entities[newName] = entities[oldName];
            }
            delete entities[oldName];
            changed = true;
        }

        const filters = inChat ? stContext.chatMetadata[mode]?.tagFilters : clothesState[`activeTagFilters_${mode}`];
        if (filters && filters[oldName] !== undefined) {
            if (filters[newName] === undefined) filters[newName] = filters[oldName];
            delete filters[oldName];
            changed = true;
        }
    });

    if (changed) {
        if (inChat && typeof stContext.saveMetadataDebounced === 'function') stContext.saveMetadataDebounced();
        else if (!inChat) saveState();
    }
    return changed;
}

function resolveAlias(name) {
    const aliases = clothesState.entityAliases || {};
    const seen = new Set();
    let current = name;
    while (aliases[current] && !seen.has(current)) {
        seen.add(current);
        current = aliases[current];
    }
    return current;
}

function recordAlias(oldName, newName) {
    if (!clothesState.entityAliases) clothesState.entityAliases = {};
    const aliases = clothesState.entityAliases;
    delete aliases[newName]; // renamed back: the old entry would now loop
    aliases[oldName] = newName;
    // A -> B then B -> C: point A straight at C
    Object.keys(aliases).forEach(key => { if (aliases[key] === oldName) aliases[key] = newName; });
}

/**
 * Other chats still hold what a renamed character wore under the old name, and they
 * can only be updated once opened. Runs on every chat change.
 */
function applyEntityAliases() {
    const aliases = clothesState.entityAliases;
    if (!aliases || Object.keys(aliases).length === 0) return;

    // If someone new took the old name, those entries are theirs
    const existing = new Set([...getExistingNames('char'), ...getExistingNames('user')]);
    ['clothes', 'location'].forEach(mode => {
        Object.keys(getActiveItems(mode)).forEach(name => {
            if (!aliases[name] || existing.has(name)) return;
            const target = resolveAlias(name);
            if (target !== name) moveEntityState(name, target);
        });
    });
}

/** Re-files everything a character or persona had under their old name. Returns how many items moved. */
function renameEntity(oldName, newName, type) {
    oldName = String(oldName || '').trim();
    newName = String(newName || '').trim();
    if (!oldName || !newName || oldName === newName) return 0;

    let moved = 0;
    clothesState.items.forEach(item => {
        if (item.type === type && item.folder === oldName) {
            item.folder = newName;
            moved++;
        }
    });
    moveEntityState(oldName, newName);
    recordAlias(oldName, newName);

    saveState();
    updateContext();
    updateSTScriptVariables();

    if (currentEntity === oldName) currentEntity = newName;
    if (currentFolder === oldName) currentFolder = newName;
    if ($('#cl-modal').is(':visible') && currentView === 'gallery') {
        renderTabs();
        renderGallery();
    }
    return moved;
}

function onPersonaRenamed(data) {
    const moved = renameEntity(data?.oldName, data?.newName, 'user');
    if (moved > 0) toastr.info(`Clothes: moved ${moved} item${moved === 1 ? '' : 's'} from "${data.oldName}" to "${data.newName}".`);
}

/**
 * SillyTavern reports a character rename with avatar file names only, before it reloads
 * the character list. The old name is read now, the new one once the list has reloaded.
 */
function onCharacterRenamed(oldAvatar, newAvatar) {
    const oldName = getContext().characters?.find(c => c && c.avatar === oldAvatar)?.name;
    if (!oldName) return;

    const started = Date.now();
    const poll = () => {
        const newName = getContext().characters?.find(c => c && c.avatar === newAvatar)?.name;
        if (newName) {
            const moved = renameEntity(oldName, newName, 'char');
            if (moved > 0) toastr.info(`Clothes: moved ${moved} item${moved === 1 ? '' : 's'} from "${oldName}" to "${newName}".`);
            return;
        }
        if (Date.now() - started < 20000) setTimeout(poll, 300);
    };
    setTimeout(poll, 300);
}

/**
 * Hand a folder's items to the current tab. When the folder's name belongs to nobody
 * any more it is treated as a rename (wearing state and other chats follow); otherwise
 * it is a plain transfer of what is shown in the current section.
 */
function moveFolderHere(source) {
    if (!source || source === currentEntity || npcSection) return;
    const isMissing = getMissingFolders(currentType).has(source);

    let moved;
    if (isMissing) {
        moved = renameEntity(source, currentEntity, currentType);
    } else {
        moved = 0;
        clothesState.items.forEach(item => {
            if (item.type === currentType && item.folder === source && (item.category || 'clothes') === currentMode) {
                item.folder = currentEntity;
                moved++;
            }
        });
        saveState();
    }

    currentFolder = currentEntity;
    renderGallery();
    toastr.success(`Moved ${moved} item${moved === 1 ? '' : 's'} from "${source}" to "${currentEntity}".`);
}

/** The strip above the grid that offers to move items over. */
function renderFolderBanner(ownItemCount) {
    const $banner = $('#cl-folder-banner').empty().hide();
    if (npcSection || filterActiveOnly || !currentEntity) return;

    const missing = getMissingFolders(currentType);
    const addButton = (source, label) => {
        $('<button class="cl-btn cl-btn-secondary cl-folder-move"></button>')
            .html('<i class="fa-solid fa-right-to-bracket"></i> ')
            .append(document.createTextNode(label))
            .on('click', () => moveFolderHere(source))
            .appendTo($banner);
    };

    if (currentFolder !== 'All' && currentFolder !== currentEntity) {
        // Looking at someone else's folder: offer to take it over
        const gone = missing.has(currentFolder);
        $('<div class="cl-folder-banner-text"></div>')
            .text(gone
                ? `"${currentFolder}" no longer exists (renamed or deleted). Its items can move to ${currentEntity}.`
                : `These items are filed under "${currentFolder}".`)
            .appendTo($banner);
        addButton(currentFolder, `Move to ${currentEntity}`);
        $banner.show();
        return;
    }

    // Items under a vanished name, unless the user chose to keep that folder as it is
    const kept = new Set(clothesState.keptFolders || []);
    const offers = [...missing.entries()].filter(([name]) => !kept.has(`${currentType}:${name}`));
    if (currentFolder === currentEntity && offers.length > 0) {
        $('<div class="cl-folder-banner-text"></div>')
            .text(ownItemCount === 0
                ? `Nothing filed under ${currentEntity} yet. Found items under names that no longer exist (renamed or deleted):`
                : 'Found items under names that no longer exist (renamed or deleted):')
            .appendTo($banner);
        offers.slice(0, 4).forEach(([name, count]) => {
            addButton(name, `Move "${name}" (${count}) here`);
            $('<button class="cl-btn cl-btn-secondary cl-folder-move cl-folder-keep"></button>')
                .text('Keep separate')
                .attr('title', 'Stop offering this. The folder stays in the list above.')
                .on('click', () => {
                    if (!clothesState.keptFolders) clothesState.keptFolders = [];
                    clothesState.keptFolders.push(`${currentType}:${name}`);
                    saveState();
                    renderGallery();
                })
                .appendTo($banner);
        });
        $banner.show();
    }
}

// --- GALLERY LOGIC ---
// Search looks at the name and the description (the prompt). Every word has to be
// found in one of them; ё counts as е so the spelling doesn't matter.
function normalizeForSearch(text) {
    return String(text || '').toLocaleLowerCase().replace(/ё/g, 'е');
}

function itemMatchesSearch(item, words) {
    const varText = getItemVariations(item).map(v => `${v.label || ''}\n${v.description || ''}`).join('\n');
    const haystack = normalizeForSearch(`${item.name || ''}\n${item.description || ''}\n${varText}`);
    return words.every(w => haystack.includes(w));
}

function getSearchWords() {
    return normalizeForSearch(searchQuery).split(/\s+/).filter(Boolean);
}

function updateHeaderMenuIndicator() {
    const searchOn = $('#cl-search-bar').is(':visible') || !!searchQuery.trim();
    const newest = getSortOrder() === 'newest';
    $('#cl-btn-header-menu').toggleClass('has-active', !!(searchOn || filterActiveOnly || newest));
}

function updateSearchButton() {
    const on = $('#cl-search-bar').is(':visible') || !!searchQuery.trim();
    $('#cl-btn-search').toggleClass('is-active', on);
    updateHeaderMenuIndicator();
}

function setSearchOpen(open) {
    $('#cl-search-bar').toggle(open);
    if (open) {
        $('#cl-search-input').trigger('focus');
    } else if (searchQuery) {
        searchQuery = '';
        $('#cl-search-input').val('');
        renderGallery();
    }
    updateSearchButton();
}

// Items are kept in the order they were added, so "newest first" is that order reversed
function getSortOrder() {
    return localStorage.getItem('clothes_sort') === 'newest' ? 'newest' : 'oldest';
}

function updateSortButton() {
    const newest = getSortOrder() === 'newest';
    $('#cl-btn-sort')
        .toggleClass('is-active', newest)
        .attr('title', newest ? 'Newest first (tap for oldest first)' : 'Oldest first (tap for newest first)');
    $('#cl-btn-sort i')
        .toggleClass('fa-arrow-down-wide-short', newest)
        .toggleClass('fa-arrow-down-short-wide', !newest);
    $('#cl-sort-label').text(newest ? 'Newest first' : 'Oldest first');
    updateHeaderMenuIndicator();
}

function renderGallery() {
    const $grid = $('#cl-gallery-grid');
    $grid.empty();

    // NPC section with nobody selected yet: nothing to show or add to
    if (npcSection && !currentEntity) {
        $('#cl-gallery-tags-filter').hide();
        $('#cl-folder-wrapper').hide();
        $('#cl-subcategory-wrapper').hide();
        $('#cl-folder-banner').hide();
        $grid.append('<div class="cl-npc-empty">Add an NPC above, or tap one of the names from your image references, to start building their wardrobe.</div>');
        return;
    }

    const tabItems = clothesState.items.filter(item =>
        item.type === currentType
        && (item.category || 'clothes') === currentMode
        && (!npcSection || item.npc === currentEntity));

    // Manage Folders
    const folders = new Set();
    tabItems.forEach(item => { if (item.folder) folders.add(item.folder); });
    folders.add(currentEntity || 'Default');

    const $folderSelect = $('#cl-folder-select');
    $folderSelect.empty();
    $folderSelect.append(`<option value="All">All ${currentMode === 'location' ? 'Locations' : 'Outfits'}</option>`);
    const missingFolders = npcSection ? new Map() : getMissingFolders(currentType);
    Array.from(folders).sort().forEach(f => {
        const label = missingFolders.has(f) ? `${f} (no longer exists)` : f;
        $folderSelect.append(`<option value="${escapeHtml(f)}">${escapeHtml(label)}</option>`);
    });

    if (currentFolder !== 'All' && !folders.has(currentFolder)) {
        $folderSelect.append(`<option value="${escapeHtml(currentFolder)}">${escapeHtml(currentFolder)}</option>`);
    }
    $folderSelect.val(currentFolder);

    // Grid Layout
    const gridSetting = localStorage.getItem('clothes_grid') || 'auto';
    $grid.removeClass('cl-grid-col-auto cl-grid-col-2 cl-grid-col-3');
    $grid.addClass(`cl-grid-col-${gridSetting}`);

    // Filter Items by Folder
    const folderItems = currentFolder === 'All'
        ? tabItems
        : tabItems.filter(item => item.folder === currentFolder);

    renderFolderBanner(folderItems.length);

    // Filter by SubCategory (if clothes mode)
    const subCatItems = currentMode === 'clothes' && currentSubCategory !== 'all'
        ? folderItems.filter(item => (item.subCategory || 'outfit') === currentSubCategory)
        : folderItems;

    // Tags filtering UI
    const tagsSet = new Set();
    subCatItems.forEach(item => {
        if (item.tags && Array.isArray(item.tags)) {
            item.tags.forEach(t => tagsSet.add(t));
        }
    });

    const $tagsFilterContainer = $('#cl-gallery-tags-filter');
    $tagsFilterContainer.empty();
    
    const multiTag = isMultiTagEnabled();
    let currentTagFilter = getActiveTagFilter(currentEntity, currentMode);

    // Drop tags that no longer exist on any visible item
    const prunedTagFilter = currentTagFilter.filter(t => tagsSet.has(t));
    // Single-tag mode can only ever show one chip as active
    const effectiveTagFilter = multiTag ? prunedTagFilter : prunedTagFilter.slice(0, 1);
    if (effectiveTagFilter.length !== currentTagFilter.length) {
        setActiveTagFilter(currentEntity, effectiveTagFilter, currentMode);
    }
    currentTagFilter = effectiveTagFilter;

    if (tagsSet.size > 0) {
        $tagsFilterContainer.show();
        $tagsFilterContainer.append(`<div class="cl-tag-chip ${!currentTagFilter.length ? 'active' : ''}" data-tag="">All</div>`);

        Array.from(tagsSet).sort().forEach(tag => {
            const isOn = currentTagFilter.includes(tag);
            $tagsFilterContainer.append(`<div class="cl-tag-chip ${isOn ? 'active' : ''}" data-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</div>`);
        });

        // Tag click handler
        $tagsFilterContainer.find('.cl-tag-chip').on('click', function() {
            const t = $(this).attr('data-tag');
            if (!t) {
                // "All" always clears everything
                setActiveTagFilter(currentEntity, [], currentMode);
            } else if (multiTag) {
                const next = currentTagFilter.includes(t)
                    ? currentTagFilter.filter(x => x !== t)
                    : currentTagFilter.concat([t]);
                setActiveTagFilter(currentEntity, next, currentMode);
            } else {
                setActiveTagFilter(currentEntity, [t], currentMode);
            }
            renderGallery();
        });
    } else {
        $tagsFilterContainer.hide();
        setActiveTagFilter(currentEntity, [], currentMode);
        currentTagFilter = [];
    }

    // Filter Items by Tag (an item matches if it carries any of the selected tags)
    const finalItems = currentTagFilter.length
        ? subCatItems.filter(item => item.tags && item.tags.some(t => currentTagFilter.includes(t)))
        : subCatItems;

    // Add New Card (only if not filtering active)
    if (!filterActiveOnly) {
        $grid.append(`
            <div class="cl-card cl-add-card" id="cl-grid-add">
                <i class="fa-solid fa-plus"></i>
                <span>Add New</span>
            </div>
        `);
        $('#cl-grid-add').on('click', () => openEditView(null));
    }

    let displayItems = finalItems;

    if (filterActiveOnly) {
        const activeItems = getActiveItems(currentMode);
        displayItems = tabItems.filter(item => {
            if (currentMode === 'clothes') {
                const subCat = item.subCategory || 'outfit';
                return activeItems[currentEntity] && parseActiveId(activeItems[currentEntity][subCat]).itemId === item.id;
            } else {
                return activeItems[currentEntity] === item.id;
            }
        });
        
        $tagsFilterContainer.hide();
        $('#cl-folder-wrapper').hide();
        $('#cl-subcategory-wrapper').hide();
    } else {
        // An NPC is already its own folder, so the folder picker is only for chat characters
        $('#cl-folder-wrapper').toggle(!npcSection);
        if (currentMode === 'clothes') $('#cl-subcategory-wrapper').show();
    }

    const searchWords = getSearchWords();
    if (searchWords.length) {
        displayItems = displayItems.filter(item => itemMatchesSearch(item, searchWords));
        if (!displayItems.length) {
            $grid.append(`<div class="cl-npc-empty">Nothing matches "${escapeHtml(searchQuery.trim())}" here.</div>`);
        }
    }

    if (getSortOrder() === 'newest') displayItems = [...displayItems].reverse();

    displayItems.forEach(item => {
        const activeItems = getActiveItems(currentMode);
        const variations = currentMode === 'clothes' ? getItemVariations(item) : [];
        const hasStack = variations.length > 0;
        let isActive = false;
        let activeVariation = null;
        if (currentMode === 'clothes') {
            const subCat = item.subCategory || 'outfit';
            const parsed = parseActiveId(activeItems[currentEntity]?.[subCat]);
            if (parsed.itemId === item.id) {
                isActive = true;
                if (parsed.variationId) {
                    activeVariation = variations.find(v => v.id === parsed.variationId) || null;
                }
            }
        } else {
            isActive = activeItems[currentEntity] === item.id;
        }
        
        // Active variation's own preview takes precedence, otherwise the card's preview or attached photos
        const images = (activeVariation && activeVariation.preview)
            ? [activeVariation.preview]
            : (item.preview ? [item.preview] : getItemImages(item));
        const imgCount = images.length;
        const placeholder = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        
        let cardImgHtml = '';
        if (imgCount <= 1) {
            cardImgHtml = `<img class="cl-card-img" src="${images[0] || placeholder}">`;
        } else {
            cardImgHtml = `<div class="cl-card-img-collage cl-collage-${imgCount}">`;
            images.forEach(src => { cardImgHtml += `<img class="cl-card-img-cell" src="${src}">`; });
            cardImgHtml += '</div>';
        }

        const stackBadgeHtml = hasStack
            ? `<div class="cl-stack-badge" title="${1 + variations.length} variations"><i class="fa-solid fa-layer-group"></i> ${1 + variations.length}</div>`
            : '';
        const activeCaptionHtml = activeVariation && activeVariation.label
            ? `<div class="cl-var-caption">${escapeHtml(activeVariation.label)}</div>`
            : '';
        
        const subCatNames = { outfit: 'Outfit', hairstyle: 'Hairstyle', accessory: 'Accessory', makeup: 'Makeup' };
        const fallbackName = item.category === 'location' ? 'Location' : (subCatNames[item.subCategory || 'outfit'] || 'Outfit');
        
        const $card = $(`
            <div class="cl-card ${isActive ? 'active-item' : ''} ${hasStack ? 'cl-card-stacked' : ''}" data-id="${item.id}">
                <div class="cl-card-media">
                    ${cardImgHtml}
                    ${stackBadgeHtml}
                    ${activeCaptionHtml}
                </div>
                <div class="cl-card-info">
                    <div class="cl-card-title" title="${escapeHtml(item.name || fallbackName)}">${escapeHtml(item.name || fallbackName)}</div>
                </div>
                <div class="cl-card-actions">
                    <button class="cl-card-btn cl-btn-edit"><i class="fa-solid fa-pen"></i></button>
                    <button class="cl-card-btn cl-card-btn-del cl-btn-del"><i class="fa-solid fa-trash"></i></button>
                </div>
            </div>
        `);

        // Click to select (or open stack picker when variations exist)
        $card.on('click', (e) => {
            if ($(e.target).closest('.cl-card-actions').length) return; // Ignore if clicking buttons
            if (hasStack) {
                openVariationPicker(item.id);
                return;
            }
            const activeItems = getActiveItems(currentMode);
            let prevRaw = null;
            if (currentMode === 'clothes') {
                const subCat = item.subCategory || 'outfit';
                prevRaw = activeItems[currentEntity]?.[subCat] || null;
                const currentlyActive = prevRaw && parseActiveId(prevRaw).itemId === item.id;
                setActiveItem(currentEntity, currentlyActive ? null : item.id, currentMode, subCat);
            } else {
                setActiveItem(currentEntity, activeItems[currentEntity] === item.id ? null : item.id, currentMode);
            }
            updateContext();
            updateSTScriptVariables();

            // If we just replaced an active variation on another card, rebuild so its cover/caption resets
            if (prevRaw && parseActiveId(prevRaw).variationId) {
                renderGallery();
                return;
            }
            
            // Update visually without rebuilding the DOM to prevent scroll jumps
            $('#cl-gallery-grid .cl-card').removeClass('active-item');
            const newActiveItems = getActiveItems(currentMode)[currentEntity];
            if (currentMode === 'clothes' && newActiveItems) {
                Object.values(newActiveItems).forEach(rawId => {
                    const { itemId } = parseActiveId(rawId);
                    if (itemId) $(`#cl-gallery-grid .cl-card[data-id="${itemId}"]`).addClass('active-item');
                });
            } else if (newActiveItems) {
                $(`#cl-gallery-grid .cl-card[data-id="${newActiveItems}"]`).addClass('active-item');
            }
        });

        // Edit
        $card.find('.cl-btn-edit').on('click', (e) => {
            e.stopPropagation();
            openEditView(item.id);
        });

        // Delete
        $card.find('.cl-btn-del').on('click', (e) => {
            e.stopPropagation();
            itemToDeleteId = item.id;
            $('#cl-custom-confirm-modal').css('display', 'flex');
        });

        $grid.append($card);
    });
}

// --- PREVIEW VIEWER ---
// Full-screen look at a generated preview. Wheel or pinch zooms, dragging moves the
// zoomed picture, a double tap zooms in or back out. ✕, Esc or a tap beside the
// picture closes it.
const VIEWER_MAX_SCALE = 8;
const viewer = { scale: 1, x: 0, y: 0, pointers: new Map(), gesture: null, moved: false, lastTap: 0, closeOnClick: false, closedAt: 0 };

function openImageViewer(src) {
    if (!src) return;
    Object.assign(viewer, { scale: 1, x: 0, y: 0, gesture: null, moved: false, lastTap: 0, closeOnClick: false });
    viewer.pointers.clear();
    $('#cl-viewer-img').attr('src', src);
    applyViewerTransform();
    $('#cl-image-viewer').css('display', 'flex');
}

function closeImageViewer() {
    $('#cl-image-viewer').hide();
    $('#cl-viewer-img').attr('src', '');
    viewer.closedAt = Date.now();
}

function isViewerOpen() {
    return $('#cl-image-viewer').is(':visible');
}

/** Keeps a zoomed picture from being dragged off screen; at fit size it stays centred. */
function clampViewer() {
    const img = document.getElementById('cl-viewer-img');
    const stage = document.getElementById('cl-viewer-stage');
    const maxX = Math.max(0, (img.offsetWidth * viewer.scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (img.offsetHeight * viewer.scale - stage.clientHeight) / 2);
    viewer.x = Math.min(maxX, Math.max(-maxX, viewer.x));
    viewer.y = Math.min(maxY, Math.max(-maxY, viewer.y));
}

function applyViewerTransform() {
    clampViewer();
    document.getElementById('cl-viewer-img').style.transform = `translate(${viewer.x}px, ${viewer.y}px) scale(${viewer.scale})`;
}

/** Point on screen relative to the stage centre, which is where the picture's centre sits at rest. */
function viewerPoint(clientX, clientY) {
    const r = document.getElementById('cl-viewer-stage').getBoundingClientRect();
    return { x: clientX - (r.left + r.width / 2), y: clientY - (r.top + r.height / 2) };
}

/** Zooms so that the spot under the given screen point stays under it. */
function zoomViewerAt(clientX, clientY, newScale) {
    const scale = Math.min(VIEWER_MAX_SCALE, Math.max(1, newScale));
    const p = viewerPoint(clientX, clientY);
    viewer.x = p.x - (p.x - viewer.x) * (scale / viewer.scale);
    viewer.y = p.y - (p.y - viewer.y) * (scale / viewer.scale);
    viewer.scale = scale;
    applyViewerTransform();
}

function zoomViewerCentre(factor) {
    const r = document.getElementById('cl-viewer-stage').getBoundingClientRect();
    zoomViewerAt(r.left + r.width / 2, r.top + r.height / 2, viewer.scale * factor);
}

function startViewerGesture() {
    const pts = [...viewer.pointers.values()];
    if (pts.length >= 2) {
        const [a, b] = pts;
        const mid = viewerPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
        viewer.gesture = {
            type: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
            scale: viewer.scale, x: viewer.x, y: viewer.y, mid,
        };
    } else if (pts.length === 1) {
        viewer.gesture = { type: 'drag', startX: pts[0].x, startY: pts[0].y, x: viewer.x, y: viewer.y };
    } else {
        viewer.gesture = null;
    }
}

function bindImageViewer() {
    const stage = document.getElementById('cl-viewer-stage');

    stage.addEventListener('pointerdown', (e) => {
        try { stage.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
        viewer.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        viewer.closeOnClick = false;
        if (viewer.pointers.size === 1) viewer.moved = false;
        else viewer.moved = true; // a second finger is a pinch, never a tap
        startViewerGesture();
    });

    stage.addEventListener('pointermove', (e) => {
        if (!viewer.pointers.has(e.pointerId)) return;
        viewer.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const g = viewer.gesture;
        if (!g) return;
        if (g.type === 'pinch') {
            const [a, b] = [...viewer.pointers.values()];
            const scale = Math.min(VIEWER_MAX_SCALE, Math.max(1, g.scale * Math.hypot(a.x - b.x, a.y - b.y) / g.dist));
            const mid = viewerPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
            // The picture point that was under the fingers' midpoint follows the midpoint
            viewer.x = mid.x - (g.mid.x - g.x) * (scale / g.scale);
            viewer.y = mid.y - (g.mid.y - g.y) * (scale / g.scale);
            viewer.scale = scale;
            applyViewerTransform();
        } else {
            const dx = e.clientX - g.startX;
            const dy = e.clientY - g.startY;
            if (Math.abs(dx) > 5 || Math.abs(dy) > 5) viewer.moved = true;
            if (viewer.scale > 1) {
                viewer.x = g.x + dx;
                viewer.y = g.y + dy;
                applyViewerTransform();
            }
        }
    });

    const endPointer = (e) => {
        if (!viewer.pointers.has(e.pointerId)) return;
        viewer.pointers.delete(e.pointerId);
        startViewerGesture(); // one finger left after a pinch carries on as a drag
        if (viewer.pointers.size || viewer.moved || e.type === 'pointercancel') return;

        // The stage captures the pointer, so e.target is always the stage: test by position
        const r = document.getElementById('cl-viewer-img').getBoundingClientRect();
        const onPicture = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (!onPicture) {
            // Close on the click that follows, not here: hidden now, the viewer would let
            // that click land on whatever is underneath (it deleted a preview once)
            viewer.closeOnClick = true;
            setTimeout(() => { if (viewer.closeOnClick) { viewer.closeOnClick = false; closeImageViewer(); } }, 500);
            return;
        }
        const now = Date.now();
        if (now - viewer.lastTap < 300) {
            viewer.lastTap = 0;
            if (viewer.scale > 1) {
                Object.assign(viewer, { scale: 1, x: 0, y: 0 });
                applyViewerTransform();
            } else {
                zoomViewerAt(e.clientX, e.clientY, 2.5);
            }
        } else {
            viewer.lastTap = now;
        }
    };
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);
    stage.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!viewer.closeOnClick) return;
        viewer.closeOnClick = false;
        closeImageViewer();
    });

    // A phone can still deliver a late click after the viewer is gone; swallow it so it
    // doesn't press a button in the wardrobe under the finger
    document.addEventListener('click', (e) => {
        if (Date.now() - viewer.closedAt < 450 && e.target.closest && e.target.closest('#cl-modal')) {
            e.preventDefault();
            e.stopPropagation();
        }
    }, true);

    stage.addEventListener('wheel', (e) => {
        e.preventDefault();
        zoomViewerAt(e.clientX, e.clientY, viewer.scale * Math.exp(-e.deltaY * 0.0015));
    }, { passive: false });

    $('#cl-viewer-zoom-in').on('click', () => zoomViewerCentre(1.5));
    $('#cl-viewer-zoom-out').on('click', () => zoomViewerCentre(1 / 1.5));
    $('#cl-viewer-reset').on('click', () => {
        Object.assign(viewer, { scale: 1, x: 0, y: 0 });
        applyViewerTransform();
    });
    $('#cl-viewer-close').on('click', closeImageViewer);

    // Capture phase, so Esc closes only the viewer and not the wardrobe behind it
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isViewerOpen()) {
            e.preventDefault();
            e.stopPropagation();
            closeImageViewer();
        }
    }, true);
    $(window).on('resize', () => {
        if (isViewerOpen()) applyViewerTransform();
        fitHeader();
    });
    // Also catches size changes that aren't a window resize, like switching to full screen
    if (typeof ResizeObserver === 'function') {
        new ResizeObserver(() => fitHeader()).observe(document.querySelector('#cl-modal .cl-header'));
    }
}

// --- EDIT LOGIC ---
function openEditView(itemId) {
    editingItemId = itemId;
    editingItemTags = [];
    editingItemVariations = [];
    const stContext = getContext();
    $('#cl-btn-describe-edit, #cl-btn-suggest-edit, #cl-btn-gen-variations').removeData('ooc');
    
    // Access editImages from the closure via the binding scope
    const getEditImages = () => { try { return window._clEditImages; } catch(e) { return []; } };
    
    if (itemId) {
        const item = clothesState.items.find(i => i.id === itemId);
        if (item) {
            $('#cl-name-edit').val(item.name || '');
            $('#cl-desc-edit').val(item.description || '');
            $('#cl-subcategory-edit').val(item.subCategory || 'outfit').trigger('change');
            if (item.tags && Array.isArray(item.tags)) {
                editingItemTags = [...item.tags];
            }
            editingItemVariations = getItemVariations(item).map(v => ({
                id: v.id,
                label: v.label || '',
                description: v.description || '',
                preview: v.preview || '',
            }));
            // Multi-image: populate editImages
            window._clEditImages = [...getItemImages(item)];
        }
    } else {
        // New item
        $('#cl-name-edit').val('');
        $('#cl-desc-edit').val('');
        window._clEditImages = [];
    }
    
    $('#cl-tags-input-edit').val('');
    $('#cl-btn-suggest-edit').toggle(currentMode === 'clothes');
    renderEditTags();
    renderPreviewBlock();
    renderVariationsBlock();
    showView('edit');
    // Render image slots after view is shown
    if (typeof renderImageSlots === 'undefined') {
        // renderImageSlots is inside bindEvents closure — we bridge via a custom event
        $(document).trigger('cl-render-slots');
    }
}

function renderEditTags() {
    const $list = $('#cl-tags-list-edit');
    $list.empty();
    editingItemTags.forEach((tag, idx) => {
        const $chip = $(`<div class="cl-tag-chip">${escapeHtml(tag)} <i class="fa-solid fa-xmark cl-tag-remove"></i></div>`);
        $chip.find('.cl-tag-remove').on('click', () => {
            editingItemTags.splice(idx, 1);
            renderEditTags();
        });
        $list.append($chip);
    });

    const suggested = new Set();
    clothesState.items.filter(i => i.type === currentType).forEach(i => {
        if (i.tags) i.tags.forEach(t => suggested.add(t));
    });
    editingItemTags.forEach(t => suggested.delete(t));

    const $suggList = $('#cl-tags-suggested-edit');
    $suggList.empty();
    // Show every known tag; the container scrolls when there are many
    Array.from(suggested).sort().forEach(tag => {
        const $chip = $(`<div class="cl-suggested-tag">+ ${escapeHtml(tag)}</div>`);
        $chip.on('click', () => {
            if (!editingItemTags.includes(tag)) {
                editingItemTags.push(tag);
                renderEditTags();
            }
        });
        $suggList.append($chip);
    });
}

async function saveCurrentEdit() {
    if (currentView !== 'edit') return;

    const name = $('#cl-name-edit').val().trim();
    const desc = $('#cl-desc-edit').val().trim();
    const rawImgs = (window._clEditImages || []).filter(Boolean);

    if (!name && !desc && rawImgs.length === 0) {
        // Empty, don't save new
        if (!editingItemId) return;
    }

    // Anything the user just picked is still a data URL; park it on disk so it
    // never reaches the settings file.
    const previousImages = editingItemId ? getItemImages(clothesState.items.find(i => i.id === editingItemId)) : [];
    const imgs = await clPersistImages(rawImgs, editingItemId || 'item');
    const droppedImages = previousImages.filter(src => !imgs.includes(src));

    // Keep the open editor pointing at the stored copies, so a second save
    // does not upload the same pictures again
    window._clEditImages = [...imgs];
    $(document).trigger('cl-render-slots');

    const subCategory = $('#cl-subcategory-edit').val();

    let defaultName = '';
    if (currentMode === 'location') {
        const count = clothesState.items.filter(i => i.type === currentType && i.category === 'location').length;
        defaultName = `Location ${editingItemId ? Math.max(1, count) : count + 1}`;
    } else {
        const count = clothesState.items.filter(i => i.type === currentType && i.category === 'clothes' && (i.subCategory || 'outfit') === subCategory && (!npcSection || i.npc === currentEntity)).length;
        const subCatNames = { outfit: 'Outfit', hairstyle: 'Hairstyle', accessory: 'Accessory', makeup: 'Makeup' };
        defaultName = `${subCatNames[subCategory] || 'Outfit'} ${editingItemId ? Math.max(1, count) : count + 1}`;
    }

    const cleanVariations = currentMode === 'clothes'
        ? editingItemVariations
            .map(v => ({
                id: v.id || generateId(),
                label: String(v.label || '').trim(),
                description: String(v.description || '').trim(),
                ...(v.preview ? { preview: v.preview } : {}),
            }))
            .filter(v => v.label || v.description)
        : [];

    const existingItem = editingItemId ? clothesState.items.find(i => i.id === editingItemId) : null;
    const previousVarPreviews = existingItem ? getItemVariations(existingItem).map(v => v.preview).filter(Boolean) : [];
    const keptVarPreviews = new Set(cleanVariations.map(v => v.preview).filter(Boolean));
    const droppedVarPreviews = previousVarPreviews.filter(src => !keptVarPreviews.has(src));

    if (editingItemId) {
        const item = existingItem;
        if (item) {
            item.name = name || defaultName;
            item.description = desc;
            item.images = imgs;
            item.imageBase64 = imgs[0] || '';
            item.subCategory = subCategory;
            item.tags = [...editingItemTags];
            if (cleanVariations.length > 0) item.variations = cleanVariations;
            else delete item.variations;
        }
    } else {
        const stContext = getContext();
        let folderName = currentFolder;
        if (currentFolder === 'All') {
            folderName = currentEntity || 'Default';
        }

        const newItem = {
            id: generateId(),
            category: currentMode,
            type: currentType,
            folder: folderName,
            subCategory: subCategory,
            name: name || defaultName,
            description: desc,
            images: imgs,
            imageBase64: imgs[0] || '',
            tags: [...editingItemTags]
        };
        if (cleanVariations.length > 0) newItem.variations = cleanVariations;
        // Tie the item to its NPC; everything else about it is an ordinary clothes item
        if (npcSection) newItem.npc = currentEntity;
        clothesState.items.push(newItem);
        editingItemId = newItem.id;

        // A new item is worn right away, except for NPCs: building their wardrobe ahead of
        // time should not put "NPC wears X" into the prompt of a scene they are not in.
        if (!npcSection) {
            const activeItems = getActiveItems(currentMode);
            if (currentMode === 'clothes') {
                if (!activeItems[currentEntity] || !activeItems[currentEntity][subCategory]) {
                    setActiveItem(currentEntity, newItem.id, currentMode, subCategory);
                }
            } else {
                if (!activeItems[currentEntity]) {
                    setActiveItem(currentEntity, newItem.id, currentMode);
                }
            }
        }
    }
    
    // Now that the item points at the new files, drop the ones it no longer uses
    droppedImages.forEach(src => { clDeleteImageFile(src); });
    droppedVarPreviews.forEach(src => { clDeleteImageFile(src); });

    saveState();
    updateSTScriptVariables();
    updateContext();
    updateStorageStatus();
}

// --- PREVIEW GENERATION ---
// A square picture for the item's card, drawn from its description through the
// connection SillyImages already has. The attached photos are never replaced, so
// "Describe with AI" always sees the real clothes, not the drawing.
const PREVIEW_LAST_REF_KEY = 'clothes_preview_last_ref';

function getPreviewTemplate(category) {
    const custom = clothesState.previewTemplates?.[category];
    if (typeof custom === 'string' && custom.trim()) return custom;
    return DEFAULT_PREVIEW_TEMPLATES[category] || DEFAULT_PREVIEW_TEMPLATES.outfit;
}

/** Stores an override, or drops it when the text is empty or just the default again. */
function setPreviewTemplate(category, text) {
    if (!clothesState.previewTemplates) clothesState.previewTemplates = {};
    const fallback = (DEFAULT_PREVIEW_TEMPLATES[category] || '').trim();
    if (!String(text).trim() || String(text).trim() === fallback) {
        delete clothesState.previewTemplates[category];
    } else {
        clothesState.previewTemplates[category] = String(text);
    }
    saveState();
}

function setPreviewBusy(busy, text) {
    previewBusy = busy;
    const item = editingItemId ? clothesState.items.find(i => i.id === editingItemId) : null;
    const $btn = $('#cl-btn-gen-preview');
    $btn.prop('disabled', busy);
    if (busy) {
        $btn.html(`<i class="fa-solid fa-spinner fa-spin"></i> ${escapeHtml(text || 'Generating...')}`);
    } else {
        $btn.html(`<i class="fa-solid fa-image"></i> ${item && item.preview ? 'Regenerate preview' : 'Generate preview'}`);
    }
}

/** Shows the item's current preview in the edit view. Locations have none. */
function renderPreviewBlock() {
    const isClothes = currentMode === 'clothes';
    $('#cl-preview-block').toggle(isClothes);
    if (!isClothes) return;

    const item = editingItemId ? clothesState.items.find(i => i.id === editingItemId) : null;
    const $box = $('#cl-preview-box').empty();
    if (item && item.preview) {
        $box.append($('<img class="cl-preview-img" alt="Preview" title="Tap to view full screen">')
            .attr('src', item.preview)
            .on('click', () => openImageViewer(item.preview)));
    } else {
        $box.append('<i class="fa-regular fa-image"></i>');
    }
    $('#cl-btn-remove-preview').toggle(!!(item && item.preview));
    setPreviewBusy(previewBusy);
}

function removeItemPreview() {
    const item = editingItemId ? clothesState.items.find(i => i.id === editingItemId) : null;
    if (!item || !item.preview) return;

    const old = item.preview;
    delete item.preview;
    saveState();
    clDeleteImageFile(old); // after the state no longer points at it
    renderPreviewBlock();
    renderVariationsBlock();
}

/**
 * "Who will be in the preview?" Lists SillyImages' references: the ones named like
 * the current tab or used last time on top, then this chat, favorites and the archive.
 * Resolves to { entry } (entry is null for "no reference"), or undefined if cancelled.
 */
function pickPreviewReference(entityName, style) {
    return new Promise(resolve => {
        const stContext = getContext();
        const iig = stContext.extensionSettings?.[IIG_MODULE_NAME] || {};
        const groups = collectPreviewReferences(iig, stContext, entityName, localStorage.getItem(PREVIEW_LAST_REF_KEY) || '');
        const sections = [['suggested', 'Suggested'], ['current', 'This chat'], ['favorites', 'Favorites'], ['archive', 'Archive']];
        const flat = [];

        const $modal = $('#cl-ref-picker-modal');
        const $list = $('#cl-ref-list');
        const $search = $('#cl-ref-search').val('');
        $('#cl-ref-style-line').text(style.source === 'sillyimages'
            ? `Style: ${style.name} (from SillyImages)`
            : `Style: ${style.name}. SillyImages has no active style.`);

        const render = () => {
            const needle = String($search.val() || '').trim().toLowerCase();
            $list.empty();
            flat.length = 0;
            let any = false;

            sections.forEach(([group, title]) => {
                const entries = groups[group].filter(e => !needle || [e.chatLabel, ...e.names].join(' ').toLowerCase().includes(needle));
                if (entries.length === 0) return;
                any = true;
                $list.append($('<div class="cl-ref-section"></div>').text(title));
                entries.forEach(entry => {
                    const idx = flat.push(entry) - 1;
                    const $row = $('<div class="cl-ref-item"><img class="cl-ref-thumb" loading="lazy" alt=""><div class="cl-ref-info"><div class="cl-ref-name"></div><div class="cl-ref-chat"></div></div></div>');
                    $row.attr('data-idx', idx);
                    $row.find('img').attr('src', entry.src);
                    $row.find('.cl-ref-name').text(entry.name || 'Unnamed');
                    $row.find('.cl-ref-chat').text(entry.chatLabel);
                    $list.append($row);
                });
            });

            if (!any) {
                $list.append($('<div class="cl-npc-empty"></div>').text(needle
                    ? 'Nothing found.'
                    : 'SillyImages has no references with a picture yet. You can still generate without one.'));
            }
        };

        const close = (value) => {
            $modal.hide().off('.clref');
            $search.off('.clref');
            $list.off('.clref');
            $('#cl-btn-ref-cancel, #cl-btn-ref-none').off('.clref');
            resolve(value);
        };

        $search.on('input.clref', render);
        $list.on('click.clref', '.cl-ref-item', function() {
            const entry = flat[Number($(this).attr('data-idx'))];
            if (entry) close({ entry });
        });
        $('#cl-btn-ref-none').on('click.clref', () => close({ entry: null }));
        $('#cl-btn-ref-cancel').on('click.clref', () => close(undefined));
        $modal.on('click.clref', (e) => { if (e.target === $modal[0]) close(undefined); });

        render();
        $modal.css('display', 'flex');
    });
}

async function generatePreviewForCurrentEdit() {
    if (previewBusy) return;

    const description = String($('#cl-desc-edit').val() || '').trim();
    if (!description) {
        toastr.warning('Describe the item first: use "Describe with AI", or write the description yourself.');
        return;
    }

    const stContext = getContext();
    const cfg = getImageGenConfig(stContext.extensionSettings);
    if (!cfg.ok) {
        toastr.error(cfg.error);
        return;
    }

    const chosenCategory = $('#cl-subcategory-edit').val();
    const category = PREVIEW_CATEGORIES.includes(chosenCategory) ? chosenCategory : 'outfit';
    const style = resolveStyle(stContext.extensionSettings[IIG_MODULE_NAME]);

    let reference = null;
    if (cfg.supportsReferences) {
        const picked = await pickPreviewReference(currentEntity, style);
        if (picked === undefined) return; // cancelled
        reference = picked.entry;
    } else {
        toastr.info(`${cfg.label} cannot take a reference picture, so the preview is drawn from the text alone.`);
    }

    setPreviewBusy(true, 'Saving...');
    try {
        // The preview needs an item to live on; Describe with AI saves first for the same reason
        await saveCurrentEdit();
        const itemId = editingItemId;
        if (!itemId) throw new Error('Could not save the item first.');

        const references = [];
        if (reference) {
            const refDataUrl = await clImageToDataUrl(reference.src);
            if (!refDataUrl) throw new Error('Could not read the reference picture.');
            references.push(splitDataUrl(refDataUrl));
        }

        const prompt = buildPreviewPrompt({
            template: getPreviewTemplate(category),
            style: style.text,
            description,
            hasReference: references.length > 0,
        });

        const generated = await generatePreviewImage(cfg, prompt, references, text => setPreviewBusy(true, text));
        setPreviewBusy(true, 'Saving...');
        const generatedDataUrl = await resolveToDataUrl(generated);
        // A card never needs more than this, and it keeps the gallery light
        const compact = await compressImage(generatedDataUrl, 1024, 1024, 0.9);

        const item = clothesState.items.find(i => i.id === itemId);
        if (!item) return; // deleted while it was drawing

        const path = await clUploadImage(compact, `${itemId}_preview`);
        const previous = item.preview;
        item.preview = path;
        if (reference && reference.key) localStorage.setItem(PREVIEW_LAST_REF_KEY, reference.key);

        saveState();
        if (previous && previous !== path) clDeleteImageFile(previous);
        toastr.success('Preview ready!');
    } catch (e) {
        console.error(LOG_PREFIX, e);
        toastr.error('Preview failed: ' + e.message);
    } finally {
        setPreviewBusy(false);
        if (currentView === 'edit') {
            renderPreviewBlock();
            renderVariationsBlock();
        }
        else if (currentView === 'gallery') renderGallery();
    }
}

function getPreviewCategory() {
    return $('#cl-setting-preview-cat').val() || 'outfit';
}

function loadPreviewTemplateEditor() {
    $('#cl-setting-preview-template').val(getPreviewTemplate(getPreviewCategory()));
}

/** Settings: which connection and style the previews will use. */
function updatePreviewStatus() {
    const stContext = getContext();
    const cfg = getImageGenConfig(stContext.extensionSettings);
    const $conn = $('#cl-preview-conn-status');
    if (cfg.ok) {
        $conn.css('color', '').text(`Connected via SillyImages: ${cfg.label}${cfg.supportsReferences ? '' : ' (no reference pictures)'}`);
    } else {
        $conn.css('color', '#f59e0b').text(cfg.error);
    }

    const style = resolveStyle(stContext.extensionSettings?.[IIG_MODULE_NAME]);
    $('#cl-preview-style-status').text(style.source === 'sillyimages'
        ? `Style: ${style.name} (from SillyImages)`
        : 'Style: built-in painterly. SillyImages "force style" is off or has no style.');

    loadPreviewTemplateEditor();
}

async function describeImageEdit() {
    const storedImages = (window._clEditImages || []).filter(Boolean);
    if (storedImages.length === 0) {
        toastr.warning("Please attach at least one image first.");
        return;
    }

    const $btn = $('#cl-btn-describe-edit');
    const oldText = $btn.html();
    $btn.html('<i class="fa-solid fa-spinner fa-spin"></i> Describing...').prop('disabled', true);

    try {
        // Images already moved to disk are paths, so read them back for the vision API
        const allImages = await clImagesToDataUrls(storedImages);
        if (allImages.length === 0) throw new Error("Could not read the attached image(s).");

        const promptType = localStorage.getItem(currentMode === 'location' ? 'location_prompt' : 'clothes_prompt') || 'brief';
        const subCat = $('#cl-subcategory-edit').val() || 'outfit';
        let prompt = "";
        
        // Models tend to drop lengths ("a black dress"), and then the RP and the previews guess wrong
        const outfitLengthRule = "\n\nLENGTH IS MANDATORY: for every garment, explicitly state its length using clear terms — tops and jackets: cropped, waist-length, hip-length, thigh-length, knee-length, ankle-length; skirts, dresses and coats: micro, mini, above-the-knee, knee-length, midi, tea-length, ankle-length, floor-length, with a train; trousers and shorts: short shorts, bermuda, cropped, ankle-length, full-length; sleeves: sleeveless, cap, short, elbow-length, three-quarter, long, extra-long. Also state the fit or silhouette (fitted, loose, oversized, A-line, bodycon, flowing). If the frame cuts a garment off, give the most likely length judging by its cut and drape instead of leaving it out.";
        const strictNegative = "\n\nCRITICAL RESTRICTION: DO NOT under ANY circumstances describe the person's physical features. DO NOT describe hair color, eye color, skin tone, moles, freckles, body shape, or age. Focus ONLY on the requested items.";
        
        if (currentMode === 'location') {
            prompt = promptType === 'detailed' 
                ? "Describe this location directly as if writing a scene description for a novel. Detail the architecture, geography, weather, lighting, mood, time of day, and any significant objects or elements. Do not describe any characters—focus strictly and exclusively on the surroundings and atmosphere. Write in a single cohesive paragraph. IMPORTANT: Begin your description directly with what the place is (e.g. 'A sprawling medieval courtyard...' or 'The dimly lit alleyway...'). NEVER start with 'This image shows', 'The image depicts', or any similar meta-commentary about an image."
                : "Describe this location directly and concisely as if writing a scene description. Focus on architecture, nature, time of day, atmosphere, and key objects. Keep it under 5 sentences. Do not describe any characters. IMPORTANT: Begin directly with what the place is (e.g. 'A cozy café...'). NEVER start with 'This image', 'The image', or any meta-commentary about an image.";
            prompt += strictNegative;
        } else {
            if (subCat === 'outfit') {
                prompt = promptType === 'detailed'
                    ? "Please provide a highly detailed, comprehensive breakdown of the clothing and outfit worn by the main person in this image. Describe every visible layer, including the style, cut, length, fit, color, material, pattern, and any unique details. Include all clothing accessories. Do not describe the person's physical features or background—focus strictly and exclusively on the garments. Provide your description in a single cohesive paragraph."
                    : "Please concisely describe the clothing and outfit worn by the main person in this image. Focus on style, length, colors, materials, and distinct clothing layers. Keep it under 5 sentences. Do not describe the person's physical features or background, ONLY the outfit.";
                prompt += outfitLengthRule + strictNegative;
            } else if (subCat === 'hairstyle') {
                // Always brief, 2-3 sentences
                prompt = "Concisely describe the hairstyle: length, texture, styling, and any hair accessories. Keep it to 2-3 sentences. Do not describe the person's face, clothing, or background—ONLY the hair.";
                prompt += strictNegative;
            } else if (subCat === 'accessory') {
                // Always brief, 2-3 sentences
                prompt = "Concisely describe the accessories: jewelry, headwear, eyewear, bags, belts, gloves, or scarves. Note materials and colors, and the length or size where it applies (e.g. choker vs. long pendant, wrist vs. elbow-length gloves, mini vs. large tote). Keep it to 2-3 sentences. Do not describe clothing or the person—ONLY the accessories.";
                prompt += strictNegative;
            } else if (subCat === 'makeup') {
                // Always brief, 2-3 sentences
                prompt = "Concisely describe the makeup: eye makeup, lip color, and cosmetic styling. Keep it to 2-3 sentences. Do not describe natural features or clothing—ONLY the makeup.";
                prompt += strictNegative;
            }
        }

        // Add multi-image context note
        if (allImages.length > 1) {
            prompt += `\n\nNOTE: ${allImages.length} images are attached. Consider ALL of them together as parts of the same ${currentMode === 'location' ? 'scene/location' : 'look/outfit'}. Combine the details from all images into a single unified description.`;
        }

        let ooc = $('#cl-btn-describe-edit').data('ooc');
        if (ooc && ooc.trim()) {
            prompt += `\n\n[User's OOC Instructions: ${ooc.trim()}]`;
        }
        
        
        let resultText = "";

        const stContext = getContext();
        if (!activeProfileName) {
            resultText = await generateRaw({ prompt: prompt, systemPrompt: '', imageList: allImages });
            if (!resultText) throw new Error("API returned empty response.");
        } else {
            const profiles = stContext?.extensionSettings?.connectionManager?.profiles || [];
            const profile = profiles.find(p => p.name === activeProfileName);
            if (!profile) throw new Error(`Profile '${activeProfileName}' not found.`);

            const contentParts = [{ type: 'text', text: prompt }];
            allImages.forEach(imgB64 => {
                contentParts.push({ type: 'image_url', image_url: { url: imgB64 } });
            });
            const messages = [{
                role: 'user', 
                content: contentParts
            }];

            const maxTokensRaw = localStorage.getItem(currentMode === 'location' ? 'location_max_tokens' : 'clothes_max_tokens') || '4000';
            const maxTokens = parseInt(maxTokensRaw, 10);

            resultText = await sendProfileRequest(profile, messages, maxTokens, 0.7);

            if (!resultText) {
                throw new Error("API returned an empty response. (Could be safety filter or unsupported vision).");
            }
        }

        $('#cl-desc-edit').val(resultText.trim());
        await saveCurrentEdit();
        toastr.success("Outfit described successfully!");

    } catch (e) {
        console.error(LOG_PREFIX, e);
        toastr.error("Failed to describe image: " + e.message);
    } finally {
        $btn.html(oldText).prop('disabled', false);
    }
}

// --- SHARED LLM & RP CONTEXT HELPERS ---
async function callClothesLLM(prompt, { images = [], temperature = 0.7, maxTokens = null } = {}) {
    const stContext = getContext();
    if (!activeProfileName) {
        const opts = { prompt, systemPrompt: '' };
        if (images.length > 0) opts.imageList = images;
        const resultText = await generateRaw(opts);
        if (!resultText) throw new Error("API returned empty response.");
        return resultText;
    }

    const profiles = stContext?.extensionSettings?.connectionManager?.profiles || [];
    const profile = profiles.find(p => p.name === activeProfileName);
    if (!profile) throw new Error(`Profile '${activeProfileName}' not found.`);

    let content;
    if (images.length > 0) {
        content = [{ type: 'text', text: prompt }];
        images.forEach(imgB64 => {
            content.push({ type: 'image_url', image_url: { url: imgB64 } });
        });
    } else {
        content = prompt;
    }

    const maxTokensRaw = maxTokens || parseInt(localStorage.getItem(currentMode === 'location' ? 'location_max_tokens' : 'clothes_max_tokens') || '4000', 10);
    const resultText = await sendProfileRequest(profile, [{ role: 'user', content }], maxTokensRaw, temperature);
    if (!resultText) {
        throw new Error("API returned an empty response.");
    }
    return resultText;
}

/** Strips <think> blocks and markdown fences, then extracts JSON object or array. */
function extractJsonFromLLM(rawText) {
    let text = String(rawText || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) text = fence[1].trim();
    try {
        return JSON.parse(text);
    } catch (_) {
        // Scan for outermost JSON array or object
        const firstObj = text.indexOf('{');
        const firstArr = text.indexOf('[');
        const starts = [firstObj, firstArr].filter(i => i !== -1).sort((a, b) => a - b);
        for (const start of starts) {
            const openChar = text[start];
            const closeChar = openChar === '{' ? '}' : ']';
            const end = text.lastIndexOf(closeChar);
            if (end > start) {
                try {
                    return JSON.parse(text.slice(start, end + 1));
                } catch (_2) { /* try next */ }
            }
        }
    }
    return null;
}

/** Detects whether the RP chat or provided text is predominantly Russian (Cyrillic). */
function detectPreferRussian(extraText = '') {
    const stContext = getContext();
    const recent = (Array.isArray(stContext?.chat) ? stContext.chat : [])
        .filter(m => m && !m.is_system && m.mes)
        .slice(-6)
        .map(m => m.mes)
        .join(' ');
    const sample = `${extraText || ''} ${recent}`;
    const cyrillic = (sample.match(/[а-яёА-ЯЁ]/g) || []).length;
    if (extraText && /[а-яёА-ЯЁ]/.test(extraText)) return true;
    return cyrillic >= 15;
}

/** Gathers target character/persona profile and recent RP messages for AI suggestions. */
function gatherRPContextForEntity(entityName, entityType) {
    const stContext = getContext();
    const targetName = entityName || (entityType === 'user' ? (stContext?.name1 || 'User') : (stContext?.name2 || 'Character'));
    let roleLabel = 'Character';
    let profileParts = [];
    let scenarioText = '';

    if (entityType === 'user') {
        roleLabel = 'User / Player Persona';
        const personaDesc = String(stContext?.powerUserSettings?.persona_description || '').trim();
        if (personaDesc) profileParts.push(personaDesc.slice(0, 1800));
    } else if (entityType === 'char') {
        roleLabel = 'Character';
        let charObj = (stContext?.characters || []).find(c => c && c.name === targetName);
        if (!charObj && typeof stContext?.characterId === 'number') {
            charObj = stContext.characters?.[stContext.characterId];
        }
        if (charObj) {
            if (charObj.description) profileParts.push(`Description: ${String(charObj.description).trim().slice(0, 1500)}`);
            if (charObj.personality) profileParts.push(`Personality: ${String(charObj.personality).trim().slice(0, 500)}`);
            if (charObj.scenario) scenarioText = String(charObj.scenario).trim().slice(0, 800);
        }
    } else {
        roleLabel = 'NPC in the roleplay';
    }

    // Fallback scenario from active character when suggesting for User or NPC
    if (!scenarioText && typeof stContext?.characterId === 'number') {
        const activeChar = stContext.characters?.[stContext.characterId];
        if (activeChar?.scenario) scenarioText = String(activeChar.scenario).trim().slice(0, 800);
    }

    // Recent chat messages (most recent ~18 non-system messages, capped at ~7000 chars)
    const rawChat = (Array.isArray(stContext?.chat) ? stContext.chat : [])
        .filter(m => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim());
    const recentLines = [];
    let charBudget = 7000;
    for (let i = rawChat.length - 1; i >= 0 && recentLines.length < 18 && charBudget > 0; i--) {
        const m = rawChat[i];
        const speaker = m.name || (m.is_user ? (stContext?.name1 || 'User') : (stContext?.name2 || 'Character'));
        let body = m.mes.trim();
        if (body.length > 900) body = body.slice(0, 900) + '...';
        const line = `${speaker}: ${body}`;
        recentLines.unshift(line);
        charBudget -= line.length;
    }

    const profileText = profileParts.join('\n').trim();
    const chatText = recentLines.join('\n\n').trim();
    return {
        targetName,
        roleLabel,
        profileText,
        scenarioText,
        chatText,
        hasContext: !!(profileText || scenarioText || chatText),
    };
}

// --- SUGGEST OUTFIT FROM RP ---
async function suggestOutfitEdit() {
    if (currentMode !== 'clothes') return;

    const $btn = $('#cl-btn-suggest-edit');
    if ($btn.prop('disabled')) return;
    const oldHtml = $btn.html();
    $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Thinking...');

    try {
        const ctx = gatherRPContextForEntity(currentEntity, currentType);
        const subCat = $('#cl-subcategory-edit').val() || 'outfit';
        const promptType = localStorage.getItem('clothes_prompt') || 'brief';
        const preferRu = detectPreferRussian();
        const ooc = String($btn.data('ooc') || '').trim();

        const outfitLengthRule = "LENGTH IS MANDATORY: for every garment, explicitly state its length using clear terms — tops and jackets: cropped, waist-length, hip-length, thigh-length, knee-length, ankle-length; skirts, dresses and coats: micro, mini, above-the-knee, knee-length, midi, tea-length, ankle-length, floor-length, with a train; trousers and shorts: short shorts, bermuda, cropped, ankle-length, full-length; sleeves: sleeveless, cap, short, elbow-length, three-quarter, long, extra-long. Also state the fit or silhouette (fitted, loose, oversized, A-line, bodycon, flowing).";
        const strictNegative = "CRITICAL RESTRICTION: DO NOT describe the person's physical features (no hair color, eye color, skin tone, moles, freckles, body shape, or age) in the description. Focus ONLY on the garments/items.";

        let subCatInstruction = '';
        if (subCat === 'outfit') {
            subCatInstruction = (promptType === 'detailed'
                ? "Design a complete, detailed outfit (all layers from outerwear/tops/bottoms or dress to footwear and small outfit details) in a single cohesive paragraph."
                : "Design a complete, concise outfit (under 5 sentences) covering style, lengths, colors, materials, footwear, and distinct clothing layers.")
                + "\n" + outfitLengthRule;
        } else if (subCat === 'hairstyle') {
            subCatInstruction = "Design a fitting hairstyle in 2-3 sentences: length, texture, styling, and any hair accessories. Do NOT mention hair color, face, or clothing.";
        } else if (subCat === 'accessory') {
            subCatInstruction = "Design fitting accessories in 2-3 sentences: jewelry, headwear, eyewear, bags, belts, gloves, or scarves with materials, colors, and sizes/lengths.";
        } else {
            subCatInstruction = "Design fitting makeup in 2-3 sentences: eye makeup, lip color, and cosmetic styling.";
        }

        const contextBlocks = [];
        contextBlocks.push(`TARGET PERSON: ${ctx.targetName} (${ctx.roleLabel})`);
        if (ctx.profileText) contextBlocks.push(`TARGET PROFILE:\n${ctx.profileText}`);
        if (ctx.scenarioText) contextBlocks.push(`SCENARIO:\n${ctx.scenarioText}`);
        if (ctx.chatText) contextBlocks.push(`RECENT ROLEPLAY:\n${ctx.chatText}`);

        let prompt = `You are a wardrobe stylist for a roleplay story.
Read the roleplay context and target person's profile below, and invent a fitting ${subCat} specifically for ${ctx.targetName}.

GENDER & FIT RULE:
Determine ${ctx.targetName}'s gender, aesthetic, social status, and personal style strictly from their profile and the roleplay text. Design masculine, feminine, or unisex clothing strictly matching who ${ctx.targetName} actually is — NEVER guess the wrong gender. Also match the setting, era, weather, mood, and current situation in the roleplay.

${subCatInstruction}
${strictNegative}

${contextBlocks.join('\n\n')}`;

        if (ooc) {
            prompt += `\n\n[User's OOC Instructions: ${ooc}]`;
        }

        prompt += `\n\nReturn ONLY valid JSON (no commentary) with this exact shape:
{
  "name": "Short evocative title (${preferRu ? 'in Russian, 2-4 words' : 'in English, 2-4 words'})",
  "description": "The ${subCat} description in English (so it works seamlessly with image previews and roleplay prompts)",
  "tags": ["2 to 4 short lowercase tags${preferRu ? ' in Russian or English matching the style' : ''}"]
}`;

        const raw = await callClothesLLM(prompt, { temperature: 0.85 });
        const parsed = extractJsonFromLLM(raw);

        if (parsed && typeof parsed === 'object' && parsed.description) {
            if (parsed.name) $('#cl-name-edit').val(String(parsed.name).trim());
            $('#cl-desc-edit').val(String(parsed.description).trim());
            if (Array.isArray(parsed.tags) && editingItemTags.length === 0) {
                parsed.tags
                    .map(t => String(t || '').trim())
                    .filter(Boolean)
                    .slice(0, 5)
                    .forEach(t => { if (!editingItemTags.includes(t)) editingItemTags.push(t); });
                renderEditTags();
            }
        } else {
            // Graceful fallback if the model returned plain text
            const fallback = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
            if (!fallback) throw new Error('AI returned an empty suggestion.');
            $('#cl-desc-edit').val(fallback);
        }

        await saveCurrentEdit();
        toastr.success(`Suggested ${subCat} for ${ctx.targetName}!`);
    } catch (e) {
        console.error(LOG_PREFIX, e);
        toastr.error('Could not suggest outfit: ' + e.message);
    } finally {
        $btn.prop('disabled', false).html(oldHtml);
    }
}

// --- OUTFIT VARIATIONS (STACK / GRADATION) ---
function getBasePreviewForCurrentEdit() {
    const item = editingItemId ? clothesState.items.find(i => i.id === editingItemId) : null;
    if (item?.preview) return item.preview;
    const imgs = (window._clEditImages || []).filter(Boolean);
    if (imgs.length > 0) return imgs[0];
    return item ? (getItemImages(item)[0] || '') : '';
}

function getBasePreviewForItem(item) {
    if (!item) return '';
    if (item.preview) return item.preview;
    return getItemImages(item)[0] || '';
}

function renderVariationsBlock() {
    const isClothes = currentMode === 'clothes';
    $('#cl-variations-block').toggle(isClothes);
    if (!isClothes) return;

    const $list = $('#cl-variations-list').empty();
    const baseSrc = getBasePreviewForCurrentEdit();
    const placeholder = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

    const missingPreviews = editingItemVariations.filter(v => !v.preview && v.description && v.description.trim()).length;
    $('#cl-btn-gen-all-var-previews')
        .toggle(missingPreviews > 0)
        .prop('disabled', variationBusy || previewBusy);

    if (editingItemVariations.length === 0) {
        return;
    }

    editingItemVariations.forEach((v, idx) => {
        const thumbSrc = v.preview || baseSrc || placeholder;
        const hasOwnPreview = !!v.preview;
        const $row = $(`
            <div class="cl-var-row" data-var-id="${escapeHtml(v.id)}">
                <div class="cl-var-thumb-wrap" title="${thumbSrc !== placeholder ? 'Tap to view full screen' : ''}">
                    <img class="cl-var-thumb" src="${thumbSrc}" alt="">
                    <div class="cl-var-caption">${escapeHtml(v.label || 'Variation')}</div>
                </div>
                <div class="cl-var-fields">
                    <input type="text" class="cl-input-field cl-var-label-input" placeholder="Label (e.g. без обуви)" value="${escapeHtml(v.label || '')}">
                    <textarea class="cl-input-field cl-var-desc-input" placeholder="Description of this variation..."></textarea>
                    <div class="cl-var-row-actions">
                        <button type="button" class="cl-card-btn cl-var-btn-gen" title="${hasOwnPreview ? 'Regenerate preview' : 'Generate preview'}"><i class="fa-solid fa-image"></i> ${hasOwnPreview ? 'Regen' : 'Preview'}</button>
                        ${hasOwnPreview ? '<button type="button" class="cl-card-btn cl-var-btn-rm-img" title="Remove own preview (use base)"><i class="fa-solid fa-rotate-left"></i></button>' : ''}
                        <button type="button" class="cl-card-btn cl-card-btn-del cl-var-btn-del" title="Delete variation"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </div>
            </div>
        `);

        $row.find('.cl-var-desc-input').val(v.description || '');

        // Live sync label & caption overlay
        $row.find('.cl-var-label-input').on('input', function() {
            const val = $(this).val();
            v.label = val;
            $row.find('.cl-var-caption').text(val.trim() || 'Variation');
        });
        $row.find('.cl-var-desc-input').on('input', function() {
            v.description = $(this).val();
        });

        // Tap thumbnail to view full screen
        if (thumbSrc !== placeholder) {
            $row.find('.cl-var-thumb-wrap').on('click', () => openImageViewer(thumbSrc));
        }

        // Generate preview for this single variation
        $row.find('.cl-var-btn-gen').prop('disabled', variationBusy || previewBusy).on('click', () => {
            generatePreviewForVariation(v.id);
        });

        // Remove own preview (fall back to base preview)
        $row.find('.cl-var-btn-rm-img').on('click', () => {
            removeVariationPreview(v.id);
        });

        // Delete variation
        $row.find('.cl-var-btn-del').on('click', () => {
            deleteVariation(v.id);
        });

        $list.append($row);
    });
}

function addManualVariation() {
    const baseDesc = String($('#cl-desc-edit').val() || '').trim();
    const preferRu = detectPreferRussian($('#cl-name-edit').val());
    editingItemVariations.push({
        id: generateId(),
        label: preferRu ? 'без обуви' : 'no shoes',
        description: baseDesc,
        preview: '',
    });
    renderVariationsBlock();
    const $inputs = $('#cl-variations-list .cl-var-label-input');
    if ($inputs.length) $inputs.last().focus().select();
}

function removeVariationPreview(varId) {
    const v = editingItemVariations.find(x => x.id === varId);
    if (!v || !v.preview) return;
    const old = v.preview;
    v.preview = '';
    const item = editingItemId ? clothesState.items.find(i => i.id === editingItemId) : null;
    if (item && Array.isArray(item.variations)) {
        const stored = item.variations.find(x => x.id === varId);
        if (stored) delete stored.preview;
        saveState();
    }
    clDeleteImageFile(old);
    renderVariationsBlock();
}

function deleteVariation(varId) {
    const idx = editingItemVariations.findIndex(x => x.id === varId);
    if (idx === -1) return;
    const [removed] = editingItemVariations.splice(idx, 1);

    // If this variation was currently equipped on any entity, fall back to the base item
    if (editingItemId) {
        const item = clothesState.items.find(i => i.id === editingItemId);
        if (item) {
            const activeItems = getActiveItems('clothes');
            const subCat = item.subCategory || 'outfit';
            Object.keys(activeItems).forEach(entity => {
                const parsed = parseActiveId(activeItems[entity]?.[subCat]);
                if (parsed.itemId === item.id && parsed.variationId === varId) {
                    setActiveItem(entity, item.id, 'clothes', subCat);
                }
            });
            item.variations = editingItemVariations.map(v => ({
                id: v.id,
                label: v.label,
                description: v.description,
                ...(v.preview ? { preview: v.preview } : {}),
            }));
            if (item.variations.length === 0) delete item.variations;
            saveState();
            updateSTScriptVariables();
            updateContext();
        }
    }
    if (removed?.preview) clDeleteImageFile(removed.preview);
    renderVariationsBlock();
}

async function generateVariationsWithAI() {
    if (variationBusy) return;
    const description = String($('#cl-desc-edit').val() || '').trim();
    if (!description) {
        toastr.warning('Describe or suggest the outfit first before splitting it into variations.');
        return;
    }

    const $btn = $('#cl-btn-gen-variations');
    const oldHtml = $btn.html();
    variationBusy = true;
    $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Splitting...');

    try {
        const itemName = String($('#cl-name-edit').val() || '').trim();
        const preferRu = detectPreferRussian(itemName);
        const ooc = String($btn.data('ooc') || '').trim();

        let prompt = `You are a roleplay wardrobe assistant. Break down the following outfit into 3 to 6 practical, natural state variations (gradations) where layers or pieces are removed — for example removing outerwear/coat/jacket, removing shoes/boots (barefoot/in socks), removing top/shirt or outer dress layer, etc., depending on what garments actually exist in the outfit.

ORIGINAL OUTFIT DESCRIPTION:
${description}

RULES:
1. Only remove garments that actually exist in the original description. Make each variation distinct and useful for roleplay (for example: without outerwear -> without shoes -> without outerwear & shoes -> without top / down to inner layer).
2. Each variation MUST have:
   - "label": a very short, clean label (1 to 4 words, lowercase) stating what changed, e.g. ${preferRu ? '"без куртки", "без обуви", "без верха", "без куртки и обуви"' : '"no jacket", "barefoot", "no top", "no coat & shoes"'}. Write "label" in ${preferRu ? 'Russian' : 'English'}.
   - "description": the COMPLETE, self-contained updated outfit description in the SAME language as the original description, keeping all remaining garments (with their exact colors, lengths, materials, and fit) and explicitly noting what is removed (e.g. barefoot, jacket removed, shirtless, etc.). NEVER describe physical body features (no hair/eye color, skin tone, body shape, or age).`;

        if (ooc) {
            prompt += `\n\n[User's OOC Instructions: ${ooc}]`;
        }

        prompt += `\n\nReturn ONLY a valid JSON array (no commentary), e.g.:
[
  { "label": "${preferRu ? 'без куртки' : 'no jacket'}", "description": "..." },
  { "label": "${preferRu ? 'без обуви' : 'barefoot'}", "description": "..." }
]`;

        const raw = await callClothesLLM(prompt, { temperature: 0.65 });
        const parsed = extractJsonFromLLM(raw);
        const list = Array.isArray(parsed)
            ? parsed
            : (parsed && Array.isArray(parsed.variations) ? parsed.variations : null);

        if (!list || list.length === 0) {
            throw new Error('Could not parse variations from AI response.');
        }

        const nextVars = list
            .map(entry => ({
                id: generateId(),
                label: String(entry?.label || '').trim().slice(0, 60),
                description: String(entry?.description || '').trim(),
                preview: '',
            }))
            .filter(v => v.label && v.description);

        if (nextVars.length === 0) {
            throw new Error('AI returned no valid variations.');
        }

        editingItemVariations = nextVars;
        await saveCurrentEdit();
        renderVariationsBlock();
        toastr.success(`Created ${nextVars.length} outfit variations!`);
    } catch (e) {
        console.error(LOG_PREFIX, e);
        toastr.error('Auto-split failed: ' + e.message);
    } finally {
        variationBusy = false;
        $btn.prop('disabled', false).html(oldHtml);
        renderVariationsBlock();
    }
}

/** Generates a preview image for one variation. The label text is NEVER added to the image prompt. */
async function generatePreviewForVariation(varId, prePickedRef = undefined) {
    if (previewBusy || variationBusy) return false;
    const variation = editingItemVariations.find(v => v.id === varId);
    if (!variation) return false;

    const description = String(variation.description || '').trim();
    if (!description) {
        toastr.warning('This variation has no description yet.');
        return false;
    }

    const stContext = getContext();
    const cfg = getImageGenConfig(stContext.extensionSettings);
    if (!cfg.ok) {
        toastr.error(cfg.error);
        return false;
    }

    const chosenCategory = $('#cl-subcategory-edit').val();
    const category = PREVIEW_CATEGORIES.includes(chosenCategory) ? chosenCategory : 'outfit';
    const style = resolveStyle(stContext.extensionSettings[IIG_MODULE_NAME]);

    let reference = null;
    if (prePickedRef !== undefined) {
        reference = prePickedRef;
    } else if (cfg.supportsReferences) {
        const picked = await pickPreviewReference(currentEntity, style);
        if (picked === undefined) return false;
        reference = picked.entry;
    }

    const $btn = $(`.cl-var-row[data-var-id="${varId}"] .cl-var-btn-gen`);
    const oldBtnHtml = $btn.html();
    variationBusy = true;
    $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> ...');

    try {
        await saveCurrentEdit();
        const itemId = editingItemId;
        if (!itemId) throw new Error('Could not save the item first.');

        const references = [];
        if (reference) {
            const refDataUrl = await clImageToDataUrl(reference.src);
            if (!refDataUrl) throw new Error('Could not read the reference picture.');
            references.push(splitDataUrl(refDataUrl));
        }

        const prompt = buildPreviewPrompt({
            template: getPreviewTemplate(category),
            style: style.text,
            description,
            hasReference: references.length > 0,
        });

        const generated = await generatePreviewImage(cfg, prompt, references, text => {
            $btn.html(`<i class="fa-solid fa-spinner fa-spin"></i> ${escapeHtml(text)}`);
        });
        const generatedDataUrl = await resolveToDataUrl(generated);
        const compact = await compressImage(generatedDataUrl, 1024, 1024, 0.9);

        const item = clothesState.items.find(i => i.id === itemId);
        if (!item) return false;

        const path = await clUploadImage(compact, `${itemId}_var_${varId}`);
        const previous = variation.preview;
        variation.preview = path;
        const storedVar = getItemVariations(item).find(v => v.id === varId);
        if (storedVar) storedVar.preview = path;
        if (reference && reference.key) localStorage.setItem(PREVIEW_LAST_REF_KEY, reference.key);

        saveState();
        if (previous && previous !== path) clDeleteImageFile(previous);
        if (prePickedRef === undefined) toastr.success(`Preview ready for "${variation.label || 'variation'}"!`);
        return true;
    } catch (e) {
        console.error(LOG_PREFIX, e);
        toastr.error(`Preview failed (${variation.label || 'variation'}): ` + e.message);
        return false;
    } finally {
        variationBusy = false;
        $btn.prop('disabled', false).html(oldBtnHtml);
        if (currentView === 'edit') renderVariationsBlock();
        else if (currentView === 'gallery') renderGallery();
    }
}

/** Picks a character reference once and generates previews for all variations missing one. */
async function generateAllVariationPreviews() {
    if (previewBusy || variationBusy) return;
    const targets = editingItemVariations.filter(v => !v.preview && v.description && v.description.trim());
    if (targets.length === 0) {
        toastr.info('All variations already have previews.');
        return;
    }

    const stContext = getContext();
    const cfg = getImageGenConfig(stContext.extensionSettings);
    if (!cfg.ok) {
        toastr.error(cfg.error);
        return;
    }

    const style = resolveStyle(stContext.extensionSettings[IIG_MODULE_NAME]);
    let reference = null;
    if (cfg.supportsReferences) {
        const picked = await pickPreviewReference(currentEntity, style);
        if (picked === undefined) return;
        reference = picked.entry;
    }

    const $btn = $('#cl-btn-gen-all-var-previews');
    const oldHtml = $btn.html();
    let okCount = 0;

    for (let i = 0; i < targets.length; i++) {
        $btn.prop('disabled', true).html(`<i class="fa-solid fa-spinner fa-spin"></i> Generating ${i + 1} / ${targets.length}...`);
        const ok = await generatePreviewForVariation(targets[i].id, reference);
        if (ok) okCount++;
        if (currentView !== 'edit') break;
    }

    $btn.prop('disabled', false).html(oldHtml);
    if (okCount > 0) {
        toastr.success(`Generated ${okCount} / ${targets.length} variation previews!`);
    }
    if (currentView === 'edit') renderVariationsBlock();
}

// --- VARIATION STACK PICKER (GALLERY) ---
function openVariationPicker(itemId) {
    const item = clothesState.items.find(i => i.id === itemId);
    if (!item) return;

    const variations = getItemVariations(item);
    const subCat = item.subCategory || 'outfit';
    const activeRaw = getActiveItems('clothes')[currentEntity]?.[subCat] || null;
    const activeParsed = parseActiveId(activeRaw);
    const isThisItemActive = activeParsed.itemId === item.id;

    const subCatNames = { outfit: 'Outfit', hairstyle: 'Hairstyle', accessory: 'Accessory', makeup: 'Makeup' };
    const fallbackName = subCatNames[subCat] || 'Outfit';
    $('#cl-var-picker-title').text(item.name || fallbackName);

    const $grid = $('#cl-var-picker-grid').empty();
    const baseSrc = getBasePreviewForItem(item);
    const placeholder = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const preferRu = detectPreferRussian(item.name || variations[0]?.label || '');

    const equipSelection = (variationId) => {
        const targetId = makeActiveId(item.id, variationId);
        const alreadyActive = activeRaw === targetId;
        setActiveItem(currentEntity, alreadyActive ? null : targetId, 'clothes', subCat);
        updateContext();
        updateSTScriptVariables();
        closeVariationPicker();
        renderGallery();
    };

    // Base (full) outfit card first
    const baseActive = isThisItemActive && !activeParsed.variationId;
    const $baseCard = $(`
        <div class="cl-var-pick-card ${baseActive ? 'active-item' : ''}">
            <div class="cl-var-pick-img-wrap">
                <img class="cl-var-pick-img" src="${baseSrc || placeholder}" alt="">
                <div class="cl-var-caption cl-var-caption-base">${escapeHtml(preferRu ? 'полный образ' : 'full look')}</div>
            </div>
        </div>
    `);
    $baseCard.on('click', () => equipSelection(null));
    $grid.append($baseCard);

    // Variation cards
    variations.forEach(v => {
        const isVarActive = isThisItemActive && activeParsed.variationId === v.id;
        const src = v.preview || baseSrc || placeholder;
        const $card = $(`
            <div class="cl-var-pick-card ${isVarActive ? 'active-item' : ''}">
                <div class="cl-var-pick-img-wrap">
                    <img class="cl-var-pick-img" src="${src}" alt="">
                    <div class="cl-var-caption">${escapeHtml(v.label || 'Variation')}</div>
                </div>
            </div>
        `);
        $card.on('click', () => equipSelection(v.id));
        $grid.append($card);
    });

    $('#cl-var-picker-unequip')
        .toggle(isThisItemActive)
        .off('click')
        .on('click', () => {
            setActiveItem(currentEntity, null, 'clothes', subCat);
            updateContext();
            updateSTScriptVariables();
            closeVariationPicker();
            renderGallery();
        });

    $('#cl-var-picker-edit')
        .off('click')
        .on('click', () => {
            closeVariationPicker();
            openEditView(item.id);
        });

    $('#cl-variation-picker-modal').css('display', 'flex');
}

function closeVariationPicker() {
    $('#cl-variation-picker-modal').hide();
}

// --- CATALOG AI STYLIST (RP -> CATALOG PICKER) ---
const stylistState = {
    who: null, // { entity, type }
    mode: 'all', // 'all' | 'looks' | 'custom'
    busy: false,
    results: [],
    vibe: '',
    tokensUsed: 0,
};

function getStylistTargets() {
    const targets = catalogTargets();
    if (npcSection && currentEntity) {
        targets.push({ entity: currentEntity, type: 'npc' });
    }
    return targets;
}

function renderStylistWhoChips() {
    const $who = $('#cl-stylist-who').empty();
    const targets = getStylistTargets();
    if (!stylistState.who || !targets.some(t => t.entity === stylistState.who.entity && t.type === stylistState.who.type)) {
        const matchCurrent = targets.find(t => t.entity === currentEntity && t.type === currentType);
        stylistState.who = matchCurrent || targets[0] || null;
    }
    targets.forEach(t => {
        const on = stylistState.who && stylistState.who.entity === t.entity && stylistState.who.type === t.type;
        const icon = t.type === 'user' ? 'fa-user' : (t.type === 'npc' ? 'fa-user-group' : 'fa-masks-theater');
        $('<div class="cl-tag-chip">')
            .toggleClass('active', on)
            .append($('<i>').addClass(`fa-solid ${icon}`), document.createTextNode(' ' + t.entity))
            .on('click', () => {
                stylistState.who = t;
                renderStylistWhoChips();
            })
            .appendTo($who);
    });
}

function openCatalogStylistModal() {
    renderStylistWhoChips();
    $('#cl-catalog-stylist-modal').css('display', 'flex');
    if (stylistState.results.length === 0) {
        runCatalogStylistLoadOnly(false);
    }
}

function closeCatalogStylistModal() {
    $('#cl-catalog-stylist-modal').hide();
}

async function runCatalogStylistLoadOnly(forceReload = false) {
    const url = safeCatalogUrl();
    if (!url) {
        $('#cl-stylist-status').css('color', '#f59e0b').text('No catalog URL configured in Settings → Outfit Catalog.');
        return null;
    }
    $('#cl-stylist-status').css('color', '').text(forceReload ? 'Reloading catalog data...' : 'Loading catalog...');
    try {
        const idx = await loadCatalogIndex(url, { forceReload });
        $('#cl-stylist-status').css('color', '').text(
            `Catalog ready: ${idx.stats.looksCount} looks · ${idx.stats.itemGroupsCount} items (${idx.stats.totalVariants} with colors)`
        );
        return idx;
    } catch (e) {
        console.error(LOG_PREFIX, e);
        $('#cl-stylist-status').css('color', '#ef4444').text('Could not load catalog: ' + e.message);
        return null;
    }
}

/** Gathers the last ~10 RP messages + target profile for the Catalog Stylist. */
function gatherStylistRPContext(entityName, entityType) {
    const base = gatherRPContextForEntity(entityName, entityType);
    const stContext = getContext();
    const rawChat = (Array.isArray(stContext?.chat) ? stContext.chat : [])
        .filter(m => m && !m.is_system && typeof m.mes === 'string' && m.mes.trim());
    const lines = [];
    let budget = 4500;
    for (let i = rawChat.length - 1; i >= 0 && lines.length < 10 && budget > 0; i--) {
        const m = rawChat[i];
        const speaker = m.name || (m.is_user ? (stContext?.name1 || 'User') : (stContext?.name2 || 'Character'));
        let body = m.mes.trim();
        if (body.length > 650) body = body.slice(0, 650) + '...';
        const line = `${speaker}: ${body}`;
        lines.unshift(line);
        budget -= line.length;
    }
    return { ...base, chatText: lines.join('\n\n').trim() };
}

async function runCatalogStylist() {
    if (stylistState.busy) return;
    if (!stylistState.who) {
        toastr.warning('Select who the outfit is for.');
        return;
    }

    const url = safeCatalogUrl();
    if (!url) {
        toastr.error('Set the catalog URL in Settings → Outfit Catalog first.');
        return;
    }

    const $btn = $('#cl-stylist-run');
    const oldHtml = $btn.html();
    stylistState.busy = true;
    $btn.prop('disabled', true).html('<i class="fa-solid fa-spinner fa-spin"></i> Loading catalog...');

    try {
        const index = await loadCatalogIndex(url);
        const target = stylistState.who;
        const mode = stylistState.mode || 'all';
        const wish = String($('#cl-stylist-ooc').val() || '').trim();
        const rp = gatherStylistRPContext(target.entity, target.type);
        const preferRu = detectPreferRussian(wish);

        // --- STAGE 1: Cheap scene brief (~500-900 tokens) ---
        $btn.html('<i class="fa-solid fa-spinner fa-spin"></i> Reading RP scene (1/2)...');
        $('#cl-stylist-status').css('color', '').text('Step 1/2: analyzing scene & character...');

        const ctxParts = [`TARGET: ${rp.targetName} (${rp.roleLabel})`];
        if (rp.profileText) ctxParts.push(`PROFILE:\n${rp.profileText.slice(0, 1200)}`);
        if (rp.scenarioText) ctxParts.push(`SCENARIO:\n${rp.scenarioText.slice(0, 500)}`);
        if (rp.chatText) ctxParts.push(`RECENT RP (last messages):\n${rp.chatText}`);
        if (wish) ctxParts.push(`USER WISH: ${wish}`);

        const stage1Prompt = `You are a wardrobe stylist analyzing a roleplay scene to filter a clothing catalog for ${rp.targetName}.
Determine ${rp.targetName}'s gender/audience ("women", "men", or "kids") strictly from their profile and RP.
Pick 2 to 4 matching tags ONLY from this catalog list: ${index.availableTags.slice(0, 20).join(', ')}.
Also give 6 to 10 English/Russian keywords for garment types, fabrics, colors, weather, mood, and the needed clothing slots from: dress, top, outerwear, bottom, legwear, shoes, bag, headwear, jewelry, accessory.

${ctxParts.join('\n\n')}

Return ONLY valid JSON:
{
  "audience": "women" | "men" | "kids",
  "tags": ["..."],
  "keywords": ["..."],
  "slots": ["..."],
  "vibe": "1 short sentence summarizing the scene & style (${preferRu ? 'in Russian' : 'in English'})"
}`;

        const stage1Raw = await callClothesLLM(stage1Prompt, { temperature: 0.4, maxTokens: 500 });
        const brief = extractJsonFromLLM(stage1Raw) || { audience: 'women', tags: [], keywords: [], slots: ['top', 'bottom', 'shoes'], vibe: '' };

        // --- LOCAL FILTERING (0 tokens) ---
        const shortlist = scoreAndShortlist(index, brief, mode);
        const shortlistText = formatShortlistForPrompt(shortlist);
        if (!shortlistText) {
            throw new Error(`No catalog items matched audience "${shortlist.audience}".`);
        }

        // --- STAGE 2: Final curated selection (~1.8k-3k tokens) ---
        $btn.html('<i class="fa-solid fa-spinner fa-spin"></i> Picking outfits (2/2)...');
        $('#cl-stylist-status').css('color', '').text('Step 2/2: selecting outfits from shortlisted catalog items...');

        let countInstruction = '';
        if (mode === 'looks') {
            countInstruction = 'Pick 3 best-fitting READY LOOKS (type "look", using exact L-codes from READY LOOKS).';
        } else if (mode === 'custom') {
            countInstruction = 'Assemble 3 distinct, cohesive CUSTOM OUTFITS (type "custom", combining compatible exact I-codes from INDIVIDUAL ITEMS).';
        } else {
            countInstruction = 'Propose 3 to 4 options: 1-2 best-fitting READY LOOKS (type "look", using L-codes) AND 2 distinct CUSTOM OUTFITS (type "custom", combining compatible I-codes from INDIVIDUAL ITEMS).';
        }

        const stage2Prompt = `You are a fashion stylist curating outfits from a catalog for ${rp.targetName} (${shortlist.audience}).
SCENE VIBE: ${brief.vibe || 'Match the roleplay context.'}
${wish ? `USER WISH: ${wish}\n` : ''}
${rp.chatText ? `RECENT RP EXCERPT:\n${rp.chatText.slice(-1800)}\n` : ''}
CATALOG SHORTLIST:
${shortlistText}

TASK:
${countInstruction}

STRICT RULES:
- Use ONLY exact codes from the shortlist above (L# for ready looks; I#.N for items — pick the color code I#.N that best matches the outfit palette!).
- For custom outfits: NEVER combine "dress" with "top"+"bottom" together; always include footwear ("shoes") unless it is a barefoot/home scene; combine harmonious colors and weather-appropriate layers (outerwear, bag, jewelry/accessory when fitting).
- Write "title" (2-4 words) and "reason" (1 short sentence) in ${preferRu ? 'Russian' : 'English'}.

Return ONLY valid JSON:
{
  "picks": [
    { "type": "look", "lookCode": "L1", "title": "...", "reason": "..." },
    { "type": "custom", "itemCodes": ["I12.1", "I45.2", "I88.1"], "title": "...", "reason": "..." }
  ]
}`;

        const stage2Raw = await callClothesLLM(stage2Prompt, { temperature: 0.75, maxTokens: 1200 });
        const stage2Json = extractJsonFromLLM(stage2Raw);
        const rawPicks = Array.isArray(stage2Json)
            ? stage2Json
            : (Array.isArray(stage2Json?.picks) ? stage2Json.picks : []);

        const assembled = rawPicks
            .map(p => assemblePickedOutfit(index, p))
            .filter(Boolean);

        if (assembled.length === 0) {
            throw new Error('AI did not return valid catalog codes. Try again.');
        }

        stylistState.results = assembled;
        stylistState.vibe = String(brief.vibe || '').trim();
        stylistState.tokensUsed = estimateTokens(stage1Prompt) + estimateTokens(stage2Prompt);

        $('#cl-stylist-status').css('color', '').text(
            `${stylistState.vibe ? stylistState.vibe + ' · ' : ''}~${(stylistState.tokensUsed / 1000).toFixed(1)}k tokens`
        );
        renderStylistResults();
    } catch (e) {
        console.error(LOG_PREFIX, e);
        $('#cl-stylist-status').css('color', '#ef4444').text('Failed: ' + e.message);
        toastr.error('Catalog Stylist failed: ' + e.message);
    } finally {
        stylistState.busy = false;
        $btn.prop('disabled', false).html(oldHtml);
    }
}

function renderStylistResults() {
    const $box = $('#cl-stylist-results').empty();
    if (!stylistState.results.length) return;

    const preferRu = detectPreferRussian(stylistState.vibe);

    stylistState.results.forEach((outfit, idx) => {
        const isLook = outfit.type === 'look';
        const badgeText = isLook
            ? (preferRu ? 'Готовый образ' : 'Ready Look')
            : (preferRu ? 'Собран из вещей' : 'Custom Mix');

        const $card = $(`
            <div class="cl-stylist-card">
                <div class="cl-stylist-card-head">
                    <span class="cl-stylist-badge ${isLook ? 'is-look' : 'is-custom'}">${escapeHtml(badgeText)}</span>
                    <div class="cl-stylist-card-title">${escapeHtml(outfit.title)}</div>
                </div>
                ${outfit.reason ? `<div class="cl-stylist-reason">${escapeHtml(outfit.reason)}</div>` : ''}
                <div class="cl-stylist-media"></div>
                <details class="cl-stylist-prompt-details">
                    <summary>${preferRu ? 'Показать описание промпта' : 'Show assembled description'}</summary>
                    <div class="cl-stylist-prompt-text"></div>
                </details>
                <div class="cl-stylist-card-actions">
                    <button type="button" class="cl-btn cl-stylist-btn-preview"><i class="fa-solid fa-image"></i> Add + preview</button>
                    <button type="button" class="cl-btn cl-btn-secondary cl-stylist-btn-add"><i class="fa-solid fa-plus"></i> Add</button>
                </div>
            </div>
        `);

        $card.find('.cl-stylist-prompt-text').text(outfit.description);
        const $media = $card.find('.cl-stylist-media');

        if (isLook) {
            if (outfit.thumb) {
                const $img = $('<img class="cl-stylist-look-img" alt="" loading="lazy" referrerpolicy="no-referrer">')
                    .attr('src', outfit.thumb)
                    .on('click', () => openImageViewer(outfit.zoomImg || outfit.thumb));
                $media.append($img);
            }
        } else {
            const $strip = $('<div class="cl-stylist-items-strip"></div>');
            outfit.items.forEach((entry, itemIdx) => {
                const $tile = $(`
                    <div class="cl-stylist-item-tile">
                        <div class="cl-stylist-item-img-wrap">
                            <img class="cl-stylist-item-img" alt="" loading="lazy" referrerpolicy="no-referrer">
                        </div>
                        <div class="cl-stylist-item-meta">
                            <div class="cl-stylist-item-cat">${escapeHtml(entry.catLabel)}</div>
                            ${entry.colorName ? `<div class="cl-stylist-item-color">${escapeHtml(entry.colorName)}</div>` : ''}
                        </div>
                        <div class="cl-stylist-color-dots"></div>
                    </div>
                `);
                const $img = $tile.find('img')
                    .attr('src', entry.thumb)
                    .on('click', () => { if (entry.zoomImg || entry.thumb) openImageViewer(entry.zoomImg || entry.thumb); });
                if (entry.crop) {
                    $img.addClass('is-cropped').css({
                        width: `${entry.crop.widthPct}%`,
                        height: `${entry.crop.heightPct}%`,
                        left: `${entry.crop.leftPct}%`,
                        top: `${entry.crop.topPct}%`,
                    });
                }

                // Interactive color variant dots: swap color locally at 0 token cost!
                if (entry.variants && entry.variants.length > 1) {
                    const $dots = $tile.find('.cl-stylist-color-dots');
                    entry.variants.slice(0, 7).forEach(v => {
                        const $dot = $('<button type="button" class="cl-stylist-dot"></button>')
                            .toggleClass('active', v.code === entry.code)
                            .css('background', v.color || '#9CA3AF')
                            .attr('title', v.colorName || v.code)
                            .on('click', (e) => {
                                e.stopPropagation();
                                const nextChosen = outfit.items.map((it, k) => ({
                                    group: it.group,
                                    variant: k === itemIdx ? v : it.variant,
                                }));
                                stylistState.results[idx] = buildCustomOutfitResult(nextChosen, outfit.title, outfit.reason);
                                renderStylistResults();
                            });
                        $dots.append($dot);
                    });
                }
                $strip.append($tile);
            });
            $media.append($strip);
        }

        $card.find('.cl-stylist-btn-add').on('click', () => addStylistOutfitToWardrobe(outfit, false));
        $card.find('.cl-stylist-btn-preview').on('click', () => addStylistOutfitToWardrobe(outfit, true));
        $box.append($card);
    });
}

function addStylistOutfitToWardrobe(outfit, makePreview = false) {
    const who = stylistState.who;
    if (!who || !outfit) return;
    const { entity, type } = who;

    const newItem = {
        id: generateId(),
        category: 'clothes',
        type: type,
        folder: entity,
        subCategory: 'outfit',
        name: outfit.title || 'Catalog Outfit',
        description: outfit.description,
        images: [],
        imageBase64: '',
        tags: Array.isArray(outfit.tags) ? [...outfit.tags] : [],
    };
    if (type === 'npc') newItem.npc = entity;
    clothesState.items.push(newItem);

    if (type !== 'npc') {
        const activeItems = getActiveItems('clothes');
        if (!activeItems[entity] || !activeItems[entity].outfit) {
            setActiveItem(entity, newItem.id, 'clothes', 'outfit');
        }
    }

    saveState();
    updateSTScriptVariables();
    updateContext();
    updateStorageStatus();

    if (makePreview) {
        closeCatalogStylistModal();
        if (type === 'npc') {
            $('.cl-mode-btn[data-mode="npc"]').trigger('click');
            switchTab(entity, 'npc');
            openEditView(newItem.id);
        } else {
            openWardrobeItem(entity, type, newItem.id);
        }
        generatePreviewForCurrentEdit();
        return;
    }

    if (currentView === 'gallery') renderGallery();
    toastr.success(`Added "${newItem.name}" to ${entity}'s wardrobe!`);
}

// --- API PROFILE LOGIC ---
function loadProfiles() {
    const stContext = getContext();
    const profiles = stContext?.extensionSettings?.connectionManager?.profiles || [];
    
    activeProfileName = localStorage.getItem('clothes_active_profile_name') || '';
    
    const $sel = $('#cl-api-profile-select');
    $sel.empty();
    
    $sel.append($('<option>', { value: '', text: 'Tavern Main API' }));
    
    profiles.forEach(p => {
        $sel.append($('<option>', { value: p.name, text: p.name }));
    });
    
    if (activeProfileName && profiles.find(p => p.name === activeProfileName)) {
        $sel.val(activeProfileName);
    } else if (!activeProfileName) {
        $sel.val('');
    } else {
        activeProfileName = '';
        $sel.val('');
    }
}

// Goes through SillyTavern's own request service, which sends the profile's key, proxy and
// endpoint. Without them the server falls back to whichever key is active for that
// provider, so the result would depend on what the tavern is currently switched to.
async function sendProfileRequest(profile, messages, maxTokens, temperature) {
    const stContext = getContext();
    const requestService = stContext.ConnectionManagerRequestService;
    if (!requestService) throw new Error("This SillyTavern version can't send requests through a profile. Update it or use Tavern Main API.");

    const ccSettings = stContext.chatCompletionSettings || {};
    const overrides = { temperature };
    const profileApiValue = profile['api-url'];

    if (profile.api === 'custom') {
        if (profileApiValue) overrides['custom_url'] = profileApiValue.trim().replace(/\/+$/, '');
        if (ccSettings.custom_include_body) overrides['custom_include_body'] = ccSettings.custom_include_body;
        if (ccSettings.custom_exclude_body) overrides['custom_exclude_body'] = ccSettings.custom_exclude_body;
        if (ccSettings.custom_include_headers) overrides['custom_include_headers'] = ccSettings.custom_include_headers;
    } else if (profile.api === 'vertexai') {
        if (ccSettings.vertexai_auth_mode) overrides['vertexai_auth_mode'] = ccSettings.vertexai_auth_mode;
        if (ccSettings.vertexai_express_project_id) overrides['vertexai_express_project_id'] = ccSettings.vertexai_express_project_id;
    }

    try {
        const result = await requestService.sendRequest(profile.id, messages, maxTokens, { includePreset: false }, overrides);
        return result?.content || '';
    } catch (e) {
        // The service wraps everything as 'API request failed'; the reason is in the cause
        throw e.cause || e;
    }
}

async function testAPIProfile() {
    const stContext = getContext();
    if (!activeProfileName) {
        const result = await generateRaw({ prompt: 'respond with "ok"', systemPrompt: '' });
        if (!result) throw new Error("Main API failed to respond.");
        return;
    }
    
    const profiles = stContext?.extensionSettings?.connectionManager?.profiles || [];
    const profile = profiles.find(p => p.name === activeProfileName);
    if (!profile) throw new Error("Profile not found.");

    await sendProfileRequest(profile, [{ role: 'user', content: 'respond with "ok"' }], 100, 0.3);
}

// --- STATE AND CONTEXT ---
// Fields beyond the item list. loadState has to carry each one over by name, or the
// next save would write the state back without it.
function adoptExtraState(source) {
    if (Array.isArray(source.npcs)) {
        clothesState.npcs = source.npcs.filter(n => typeof n === 'string' && n.trim());
    }
    if (source.previewTemplates && typeof source.previewTemplates === 'object' && !Array.isArray(source.previewTemplates)) {
        clothesState.previewTemplates = source.previewTemplates;
    }
    if (source.entityAliases && typeof source.entityAliases === 'object' && !Array.isArray(source.entityAliases)) {
        clothesState.entityAliases = source.entityAliases;
    }
    if (Array.isArray(source.keptFolders)) {
        clothesState.keptFolders = source.keptFolders.filter(k => typeof k === 'string');
    }
    if (typeof source.catalogUrl === 'string') {
        clothesState.catalogUrl = source.catalogUrl;
    }
}

function loadState() {
    try {
        const stContext = getContext();
        let loaded = false;
        
        // Try to load from server sync first
        if (stContext && stContext.extensionSettings && stContext.extensionSettings.clothes_v2) {
            const parsed = stContext.extensionSettings.clothes_v2;
            if (Array.isArray(parsed.items)) clothesState.items = parsed.items;
            adoptExtraState(parsed);
            if (parsed.activeCharItemId) clothesState.activeCharItemId = parsed.activeCharItemId;
            if (parsed.activeUserItemId) clothesState.activeUserItemId = parsed.activeUserItemId;
            loaded = true;
        }

        if (!loaded) {
            // Fallback to localStorage
            const saved = localStorage.getItem('clothes_state_v2');
            if (saved) {
                const lp = JSON.parse(saved);
                if (Array.isArray(lp.items)) clothesState.items = lp.items;
                adoptExtraState(lp);
                if (lp.activeCharItemId) clothesState.activeCharItemId = lp.activeCharItemId;
                if (lp.activeUserItemId) clothesState.activeUserItemId = lp.activeUserItemId;
                saveState(); // push to server
            } else {
                // Migrate from old state if exists
                const oldSaved = localStorage.getItem('clothes_state');
                if (oldSaved) {
                    const old = JSON.parse(oldSaved);
                    if (old.char && (old.char.name || old.char.description || old.char.imageBase64)) {
                        const id = generateId();
                        clothesState.items.push({ id, type: 'char', folder: 'Default', ...old.char });
                        clothesState.activeCharItemId = id;
                    }
                    if (old.user && (old.user.name || old.user.description || old.user.imageBase64)) {
                        const id = generateId();
                        clothesState.items.push({ id, type: 'user', folder: 'Default', ...old.user });
                        clothesState.activeUserItemId = id;
                    }
                    localStorage.removeItem('clothes_state'); // Clear old
                    saveState();
                }
            }
        }
    } catch(e) {
        console.error("Clothes loadState error:", e);
    }

    const theme = localStorage.getItem('clothes_theme') || 'blue';
    $('#cl-setting-theme').val(theme).trigger('change');
    
    const promptSetting = localStorage.getItem('clothes_prompt') || 'brief';
    $('#cl-setting-prompt').val(promptSetting).trigger('change');
    
    const locPrompt = localStorage.getItem('location_prompt') || 'brief';
    $('#cl-setting-loc-prompt').val(locPrompt).trigger('change');
    
    const grid = localStorage.getItem('clothes_grid') || 'auto';
    $('#cl-setting-grid').val(grid).trigger('change');
    
    const depth = localStorage.getItem('clothes_depth') || '0';
    $('#cl-setting-depth').val(depth);
    
    const locDepth = localStorage.getItem('location_depth') || '0';
    $('#cl-setting-loc-depth').val(locDepth);
    
    const maxTokens = localStorage.getItem('clothes_max_tokens') || '4000';
    $('#cl-setting-max-tokens').val(maxTokens);
    
    const locMaxTokens = localStorage.getItem('location_max_tokens') || '4000';
    $('#cl-setting-loc-max-tokens').val(locMaxTokens);
    
    const locInject = localStorage.getItem('location_inject_mode') || 'text';
    $('#cl-setting-loc-inject').val(locInject).trigger('change');
    
    $('#cl-setting-multi-tag').prop('checked', isMultiTagEnabled());
    $('#cl-setting-catalog-url').val(clothesState.catalogUrl || '');
    updateSortButton();
    const fullscreen = localStorage.getItem('clothes_fullscreen') === 'true';
    $('#cl-setting-fullscreen').prop('checked', fullscreen);
    applyFullscreen(fullscreen);
    loadPreviewTemplateEditor();

    const quickMode = getQuickAccessMode();
    $('#cl-setting-quick-icon').val(quickMode).trigger('change');
    
    // One-time migration: imageBase64 -> images[] + compression
    setTimeout(async () => {
        let changed = false;
        for (let item of clothesState.items) {
            // Migrate single imageBase64 to images array
            if (!item.images) {
                item.images = item.imageBase64 ? [item.imageBase64] : [];
                changed = true;
            }
            // Compress any large images still held inline (disk paths are left alone)
            for (let idx = 0; idx < item.images.length; idx++) {
                if (isDataUrl(item.images[idx]) && item.images[idx].length > 300000) {
                    try {
                        item.images[idx] = await compressImage(item.images[idx], 800, 800, 0.7);
                        changed = true;
                    } catch(e) {}
                }
            }
            // Keep imageBase64 in sync as first image for backward compat
            item.imageBase64 = item.images[0] || '';
        }
        if (changed) {
            saveState();
            console.log("Clothes extension migrated/compressed images.");
        }

        const inline = getInlineImageStats();
        if (inline.count > 0) {
            console.warn(`${LOG_PREFIX} ${inline.count} image(s) (~${formatBytes(inline.bytes)}) are still embedded in settings. Settings -> Image Storage -> "Move images to disk" will offload them.`);
        }
        updateStorageStatus();
    }, 2000);
}

function saveState() {
    const stContext = getContext();
    if (stContext && stContext.extensionSettings) {
        stContext.extensionSettings.clothes_v2 = clothesState;
        if (typeof stContext.saveSettingsDebounced === 'function') {
            stContext.saveSettingsDebounced();
        }
    }
    saveLocalMirror();
}

// localStorage is only a convenience copy (loadState reads it when the server has
// nothing), and the browser caps it at ~5 MB for the whole origin. Running out of
// room there must never fail a save, so it degrades step by step:
// full copy -> copy without inline images -> no copy at all.
function saveLocalMirror() {
    const KEY = 'clothes_state_v2';
    const trySet = (value) => {
        try {
            localStorage.setItem(KEY, value);
            return true;
        } catch (e) {
            return false;
        }
    };

    if (trySet(JSON.stringify(clothesState))) return;

    // Embedded base64 is what blows the quota; paths to files on disk are tiny.
    const slim = {
        ...clothesState,
        items: (clothesState.items || []).map(item => {
            const kept = getItemImages(item).filter(src => !isDataUrl(src));
            return { ...item, images: kept, imageBase64: kept[0] || '' };
        }),
    };
    if (trySet(JSON.stringify(slim))) {
        console.warn(`${LOG_PREFIX} localStorage is full; saved a copy without embedded images. Use Settings -> Image Storage -> "Move images to disk".`);
        return;
    }

    // Drop the stale copy rather than leave an outdated one that loadState could prefer later
    try { localStorage.removeItem(KEY); } catch (e) {}
    console.warn(`${LOG_PREFIX} localStorage is full; skipped the local backup copy (settings.json is unaffected).`);
}

function applyFullscreen(on) {
    $('#cl-modal').toggleClass('cl-fullscreen', !!on);
    fitHeader();
}

/**
 * Tightens the header spacing only when the buttons don't fit at full spacing. The
 * room depends on the screen, full-screen mode and the theme's font size, so it is
 * measured rather than guessed from the screen width.
 */
function fitHeader() {
    const header = document.querySelector('#cl-modal .cl-header');
    if (!header || !header.offsetWidth) return; // hidden: measured when the wardrobe opens
    const steps = ['cl-header-tight-1', 'cl-header-tight-2', 'cl-header-tight-3'];
    header.classList.remove(...steps);
    const overflows = () => header.scrollWidth > header.clientWidth + 1;
    for (const step of steps) {
        if (!overflows()) break;
        header.classList.remove(...steps);
        header.classList.add(step);
    }
}

function getQuickAccessMode() {
    const mode = localStorage.getItem('clothes_quick_icon_mode');
    if (mode === 'off' || mode === 'chatbar' || mode === 'float') return mode;
    // Migration from the old boolean-only setting
    return localStorage.getItem('clothes_quick_icon') === 'true' ? 'chatbar' : 'off';
}

function applyQuickAccessMode(mode) {
    if (!mode) mode = 'off';
    toggleQuickIcon(mode === 'chatbar');
    toggleQuickFab(mode === 'float');
}

function toggleQuickIcon(show) {
    if (show) {
        if ($('#cl-quick-icon').length === 0) {
            const injectIcon = () => {
                const $btn = $('#extensionsMenuButton');
                if ($btn.length) {
                    // We match the exact classes of the wand button so it inherits hover states and alignment naturally
                    $btn.after(`
                        <div id="cl-quick-icon" title="Clothes" class="fa-solid fa-shirt interactable" style="cursor:pointer; order: 99;" tabindex="0"></div>
                    `);
                    $('#cl-quick-icon').on('click', () => {
                        $('#clothes-wand-item').trigger('click');
                    });
                } else {
                    setTimeout(injectIcon, 250);
                }
            };
            injectIcon();
        }
    } else {
        $('#cl-quick-icon').remove();
    }
}

function getClothesFabPos() {
    let pos = { left: window.innerWidth - 80, top: window.innerHeight - 150 };
    try {
        const stored = localStorage.getItem('clothes_fab_pos');
        if (stored) pos = JSON.parse(stored);
    } catch (e) {}
    return pos;
}

function placeClothesFab($fab) {
    const pos = getClothesFabPos();
    $fab.css({
        left: Math.max(0, Math.min(pos.left, window.innerWidth - 48)) + 'px',
        top: Math.max(0, Math.min(pos.top, window.innerHeight - 48)) + 'px',
    });
}

function createClothesFab() {
    if ($('#cl-quick-fab').length) return $('#cl-quick-fab');

    $(`
        <div id="cl-quick-fab" title="Clothes (drag to move)">
            <i class="fa-solid fa-shirt" id="cl-quick-fab-icon"></i>
        </div>
    `).appendTo('body');

    const $fab = $('#cl-quick-fab');
    placeClothesFab($fab);

    const el = $fab[0];
    let isDragging = false;
    let wasDragged = false;
    let startX, startY, initialLeft, initialTop;
    let currentDx = 0, currentDy = 0;
    let rafId = null;

    const dragStart = (e) => {
        if (e.type === 'mousedown' && e.button !== 0) return;
        isDragging = false;
        wasDragged = false;
        const event = e.type.startsWith('touch') ? e.touches[0] : e;
        startX = event.clientX; startY = event.clientY;
        initialLeft = el.offsetLeft; initialTop = el.offsetTop;
        currentDx = 0; currentDy = 0;
        el.style.cursor = 'grabbing';
    };

    const dragMove = (e) => {
        if (startX === undefined) return;
        const event = e.type.startsWith('touch') ? e.touches[0] : e;
        const dx = event.clientX - startX;
        const dy = event.clientY - startY;

        if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
            isDragging = true;
            wasDragged = true;
        }

        if (isDragging) {
            if (e.cancelable) e.preventDefault();
            const newLeft = Math.max(0, Math.min(initialLeft + dx, window.innerWidth - el.offsetWidth));
            const newTop = Math.max(0, Math.min(initialTop + dy, window.innerHeight - el.offsetHeight));
            currentDx = newLeft - initialLeft;
            currentDy = newTop - initialTop;

            if (rafId) cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(() => {
                el.style.transform = `translate3d(${currentDx}px, ${currentDy}px, 0)`;
            });
        }
    };

    const dragEnd = () => {
        if (startX === undefined) return;
        startX = undefined;
        if (rafId) cancelAnimationFrame(rafId);
        el.style.cursor = 'grab';

        if (isDragging) {
            el.style.transform = 'none';
            el.style.left = (initialLeft + currentDx) + 'px';
            el.style.top = (initialTop + currentDy) + 'px';
            localStorage.setItem('clothes_fab_pos', JSON.stringify({ left: initialLeft + currentDx, top: initialTop + currentDy }));
            isDragging = false;
            setTimeout(() => { wasDragged = false; }, 300);
        }
    };

    el.addEventListener('mousedown', dragStart, { passive: false });
    el.addEventListener('touchstart', dragStart, { passive: false });
    document.addEventListener('mousemove', dragMove, { passive: false });
    document.addEventListener('touchmove', dragMove, { passive: false });
    document.addEventListener('mouseup', dragEnd);
    document.addEventListener('touchend', dragEnd);
    document.addEventListener('touchcancel', dragEnd);
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    el.addEventListener('click', (e) => {
        if (isDragging || wasDragged) {
            e.preventDefault();
            e.stopPropagation();
            wasDragged = false;
            return;
        }
        $('#clothes-wand-item').trigger('click');
    }, true);

    $(window).on('resize.clfab', () => {
        if ($fab.is(':visible')) placeClothesFab($fab);
    });

    return $fab;
}

function toggleQuickFab(show) {
    if (show) {
        createClothesFab().show();
    } else {
        $('#cl-quick-fab').hide();
    }
}

function updateContext() {
    const stContext = getContext();
    if (!stContext.extensionPrompts) stContext.extensionPrompts = {};

    // Do Clothes
    let clothesContextStr = "";
    const activeClothes = getActiveItems('clothes');
    Object.keys(activeClothes).forEach(entityName => {
        const itemIds = Object.values(activeClothes[entityName] || {});
        itemIds.forEach(rawId => {
            const resolved = resolveEquippedItem(rawId);
            if (resolved && resolved.description) {
                const subCatNames = { outfit: 'Outfit', hairstyle: 'Hairstyle', accessory: 'Accessories', makeup: 'Makeup' };
                const modeLabel = subCatNames[resolved.item.subCategory || 'outfit'] || 'Outfit';
                let namePart = resolved.displayName ? ` (${resolved.displayName})` : '';
                clothesContextStr += `${entityName}'s ${modeLabel}${namePart}:\n${resolved.description}\n\n`;
            }
        });
    });

    clothesContextStr = clothesContextStr.trim();
    if (clothesContextStr) {
        const depth = parseInt(localStorage.getItem('clothes_depth') || '0', 10);
        stContext.setExtensionPrompt('clothes', `[System Note: Current Clothing / Outfits]\n${clothesContextStr}`, 1, depth);
    } else {
        delete stContext.extensionPrompts['clothes'];
    }

    // Do Locations
    let locContextStr = "";
    const activeLocations = getActiveItems('location');
    const injectMode = localStorage.getItem('location_inject_mode') || 'text';
    
    Object.keys(activeLocations).forEach(entityName => {
        const itemId = activeLocations[entityName];
        const item = clothesState.items.find(i => i.id === itemId);
        if (item && item.description) {
            // Always inject text description if available
            let namePart = item.name ? ` (${item.name})` : '';
            locContextStr += `${entityName}'s Location${namePart}:\n${item.description}\n\n`;
        }
    });

    locContextStr = locContextStr.trim();
    if (locContextStr) {
        const depth = parseInt(localStorage.getItem('location_depth') || '0', 10);
        stContext.setExtensionPrompt('clothes_locations', `[System Note: Current Locations]\n${locContextStr}`, 1, depth);
    } else {
        delete stContext.extensionPrompts['clothes_locations'];
    }
}

// --- IMAGE INJECTION FOR MULTIMODAL ---
async function onChatCompletionPromptReady(eventData) {
    const injectMode = localStorage.getItem('location_inject_mode') || 'text';
    if (injectMode !== 'image') return;

    const { chat, dryRun } = eventData;
    if (dryRun || !chat || !Array.isArray(chat)) return;

    const activeLocations = getActiveItems('location');
    const imagesToInject = [];

    for (const entityName of Object.keys(activeLocations)) {
        const itemId = activeLocations[entityName];
        const item = clothesState.items.find(i => i.id === itemId);
        // Stored images may be disk paths; the API needs the actual bytes
        const itemImages = await clImagesToDataUrls(getItemImages(item));
        if (itemImages.length > 0) {
            imagesToInject.push({ entityName, item, itemImages });
        }
    }

    if (imagesToInject.length === 0) return;
    
    // Find the last system message or first user message to attach images to
    let targetIdx = -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i].role === 'system') {
            targetIdx = i;
            break;
        }
    }
    if (targetIdx === -1) {
        // Fallback: find first user message
        for (let i = 0; i < chat.length; i++) {
            if (chat[i].role === 'user') {
                targetIdx = i;
                break;
            }
        }
    }
    if (targetIdx === -1) return;
    
    const msg = chat[targetIdx];
    
    // Convert content to array format if it's a string
    if (typeof msg.content === 'string') {
        msg.content = [{ type: 'text', text: msg.content }];
    }
    
    // Append images
    let totalInjected = 0;
    imagesToInject.forEach(({ entityName, item, itemImages }) => {
        itemImages.forEach(imgSrc => {
            msg.content.push({
                type: 'image_url',
                image_url: { url: imgSrc, detail: 'low' }
            });
            totalInjected++;
        });
        // Add a text label
        const namePart = item.name ? ` (${item.name})` : '';
        msg.content.push({
            type: 'text',
            text: `[${entityName}'s current location${namePart}]`
        });
    });
    
    console.log(`${LOG_PREFIX} Injected ${imagesToInject.length} location image(s) into prompt`);
}

function initializeExtension() {
    attachToUI();
    buildModal();
    loadState();
    applyEntityAliases();
    updateSTScriptVariables();
    updateContext();

    if (typeof eventSource !== 'undefined') {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            applyEntityAliases();
            updateContext();
            updateSTScriptVariables();
        });

        // Follow renames, so the wardrobe stays with the character or persona.
        // Guarded: older SillyTavern builds do not have these events.
        if (event_types.PERSONA_RENAMED) eventSource.on(event_types.PERSONA_RENAMED, onPersonaRenamed);
        if (event_types.CHARACTER_RENAMED) eventSource.on(event_types.CHARACTER_RENAMED, onCharacterRenamed);
        
        // Hook into prompt assembly to inject location images for multimodal
        eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, async (eventData) => {
            await onChatCompletionPromptReady(eventData);
        });
    }

    // --- FETCH INTERCEPTOR ---
    // Intercepts ALL chat-completion requests (including DreamAlbum's direct fetch)
    // and injects location images when image injection mode is enabled.
    const _originalFetch = window.fetch;
    window.fetch = async function(url, options) {
        if (typeof url === 'string' && url.includes('/api/backends/chat-completions/generate') && options?.body) {
            try {
                const injectMode = localStorage.getItem('location_inject_mode') || 'text';
                if (injectMode === 'image') {
                    const bodyObj = JSON.parse(options.body);
                    if (bodyObj.messages && Array.isArray(bodyObj.messages)) {
                        const injected = await injectLocationImagesIntoMessages(bodyObj.messages);
                        if (injected) {
                            options = { ...options, body: JSON.stringify(bodyObj) };
                            console.log(`${LOG_PREFIX} [fetch interceptor] Injected location images into external request`);
                        }
                    }
                }
            } catch (e) {
                console.error(`${LOG_PREFIX} fetch interceptor error:`, e);
            }
        }
        return _originalFetch.call(this, url, options);
    };
}

/**
 * Injects location images into a messages array (used by fetch interceptor).
 * Returns true if images were injected.
 */
async function injectLocationImagesIntoMessages(messages) {
    const activeLocations = getActiveItems('location');
    const imagesToInject = [];

    for (const entityName of Object.keys(activeLocations)) {
        const itemId = activeLocations[entityName];
        const item = clothesState.items.find(i => i.id === itemId);
        // Stored images may be disk paths; the API needs the actual bytes
        const itemImages = await clImagesToDataUrls(getItemImages(item));
        if (itemImages.length > 0) {
            imagesToInject.push({ entityName, item, itemImages });
        }
    }

    if (imagesToInject.length === 0) return false;
    
    // Find the best target: last system message, or first user message
    let targetIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'system') { targetIdx = i; break; }
    }
    if (targetIdx === -1) {
        for (let i = 0; i < messages.length; i++) {
            if (messages[i].role === 'user') { targetIdx = i; break; }
        }
    }
    if (targetIdx === -1) return false;
    
    const msg = messages[targetIdx];
    
    // Convert content to array format if it's a string
    if (typeof msg.content === 'string') {
        msg.content = [{ type: 'text', text: msg.content }];
    }
    
    imagesToInject.forEach(({ entityName, item, itemImages }) => {
        itemImages.forEach(imgSrc => {
            msg.content.push({
                type: 'image_url',
                image_url: { url: imgSrc, detail: 'low' }
            });
        });
        const namePart = item.name ? ` (${item.name})` : '';
        msg.content.push({
            type: 'text',
            text: `[${entityName}'s current location${namePart}]`
        });
    });
    
    return true;
}

$(document).ready(() => {
    setTimeout(initializeExtension, 1500);
});
