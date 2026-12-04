/**
 * Token-efficient AI stylist for the external Outfit Lab catalog (data.js).
 *
 * Loads `data.js` from the configured catalog URL (via fetch on CORS hosts like
 * GitHub Pages, or via a temporary <script> tag on local servers without CORS),
 * collapses color variants into compact groups, scores candidates locally, and
 * resolves LLM-picked short codes back to full catalog prompts and thumbnails.
 */

const FOLDER_AUD = { men: ['men'], kids: ['kids'], 'hair-men': ['men'] };
const APP_CATS = new Set(['hair', 'makeup', 'fantasy', 'jewelry']);
const UNDER_TAG = 'бельё/купальник';
const TAG_ALIAS = { 'бельё': UNDER_TAG, 'белье': UNDER_TAG };

export const CAT_LABELS = {
    dress: 'Платье / костюм',
    top: 'Верх',
    outerwear: 'Верхняя одежда',
    bottom: 'Низ',
    legwear: 'Колготки / чулки',
    shoes: 'Обувь',
    bag: 'Сумка',
    headwear: 'Головной убор',
    jewelry: 'Украшения',
    accessory: 'Аксессуары',
    hair: 'Волосы',
    makeup: 'Макияж',
    fantasy: 'Фэнтези',
    other: 'Другое',
};

// Same slot order as Outfit Lab's buildPrompt()
const SLOT_ORDER = [
    'dress:under', 'top:under', 'bottom:under',
    'dress', 'top', 'outerwear', 'bottom', 'legwear',
    'shoes', 'bag', 'headwear', 'jewelry', 'accessory',
    'hair', 'makeup', 'fantasy', 'other',
];

const OUTFIT_CATS = new Set([
    'dress', 'top', 'outerwear', 'bottom', 'legwear',
    'shoes', 'bag', 'headwear', 'jewelry', 'accessory', 'fantasy', 'other',
]);

const UNDER_CATS = new Set(['top', 'bottom', 'dress']);

const catalogCache = new Map(); // dataJsUrl -> { index, loadedAt }

function normalizeBaseUrl(rawUrl) {
    const url = new URL(rawUrl);
    if (!url.pathname.endsWith('/')) {
        if (/\.html?$/i.test(url.pathname)) {
            url.pathname = url.pathname.replace(/[^/]+$/, '');
        } else {
            url.pathname += '/';
        }
    }
    url.search = '';
    url.hash = '';
    return url.href;
}

export function directImage(u, baseUrl = '') {
    u = String(u || '').trim();
    if (!u) return '';
    const g = u.match(/drive\.google\.com\/(?:file\/d\/|open\?(?:[^#]*&)?id=|uc\?(?:[^#]*&)?id=|thumbnail\?(?:[^#]*&)?id=)([\w-]{10,})/);
    if (g) return `https://drive.google.com/thumbnail?id=${g[1]}&sz=w2000`;
    if (/(^|\/\/)(www\.)?dropbox\.com\//.test(u)) {
        return u.replace(/\/\/(www\.)?dropbox\.com/, '//dl.dropboxusercontent.com').replace(/([?&])dl=\d/, '$1raw=1');
    }
    if (/^https?:\/\//i.test(u) || u.startsWith('data:')) return u;
    if (baseUrl) {
        try { return new URL(u, baseUrl).href; } catch (_) { /* ignore */ }
    }
    return u;
}

export function thumbUrl(directUrl, width = 480) {
    if (!directUrl) return '';
    if (/drive\.google\.com\/thumbnail/.test(directUrl)) {
        return directUrl.replace(/sz=w\d+/, `sz=w${width}`);
    }
    return directUrl;
}

function normTags(raw) {
    const list = typeof raw === 'string' ? raw.split(/[,;]/) : (Array.isArray(raw) ? raw : []);
    const seen = new Set();
    const out = [];
    for (const t of list) {
        let s = String(t || '').trim().toLowerCase();
        if (TAG_ALIAS[s]) s = TAG_ALIAS[s];
        if (!s || seen.has(s)) continue;
        seen.add(s);
        out.push(s);
    }
    return out;
}

function normAud(raw) {
    const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
    const valid = list.map(a => String(a || '').trim().toLowerCase()).filter(a => a === 'women' || a === 'men' || a === 'kids');
    return valid.length ? [...new Set(valid)] : ['women'];
}

function legacyCat(r) {
    const c = String(r?.category || 'other').trim().toLowerCase();
    return CAT_LABELS[c] ? c : 'other';
}

function shortenPrompt(prompt, maxChars = 72) {
    const clean = String(prompt || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    // First clause usually names the garment, length, color and primary material
    const first = clean.split(/[.;]/)[0].trim();
    if (first.length <= maxChars) return first;
    return first.slice(0, maxChars - 1).replace(/\s+\S*$/, '').trim() + '…';
}

function computeRegionCrop(polygons, imgW, imgH) {
    if (!Array.isArray(polygons) || !imgW || !imgH) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let count = 0;
    for (const poly of polygons) {
        if (!Array.isArray(poly)) continue;
        for (const pt of poly) {
            if (!Array.isArray(pt) || pt.length < 2) continue;
            const x = Number(pt[0]);
            const y = Number(pt[1]);
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            count++;
        }
    }
    if (count < 3 || maxX <= minX || maxY <= minY) return null;

    const boxW = maxX - minX;
    const boxH = maxY - minY;
    // Standalone item photos already frame the garment; only crop when it's a sub-region
    if (boxW / imgW >= 0.78 && boxH / imgH >= 0.78) return null;

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const pad = 1.25;
    const size = Math.min(Math.max(boxW, boxH) * pad, Math.min(imgW, imgH));
    if (size <= 0) return null;

    let cropX = cx - size / 2;
    let cropY = cy - size / 2;
    cropX = Math.max(0, Math.min(imgW - size, cropX));
    cropY = Math.max(0, Math.min(imgH - size, cropY));

    return {
        widthPct: +(imgW / size * 100).toFixed(2),
        heightPct: +(imgH / size * 100).toFixed(2),
        leftPct: +(-cropX / size * 100).toFixed(2),
        topPct: +(-cropY / size * 100).toFixed(2),
    };
}

function parseDataJsText(text) {
    const trimmed = String(text || '').trim();
    const eq = trimmed.indexOf('=');
    if (eq === -1) throw new Error('Unexpected data.js format.');
    let jsonPart = trimmed.slice(eq + 1).trim();
    if (jsonPart.endsWith(';')) jsonPart = jsonPart.slice(0, -1).trim();
    const parsed = JSON.parse(jsonPart);
    if (!Array.isArray(parsed)) throw new Error('Catalog LOOKS is not an array.');
    return parsed;
}

/** Loads window.LOOKS via a temporary <script> tag (bypasses CORS for local servers). */
function loadDataJsViaScript(dataJsUrl) {
    return new Promise((resolve, reject) => {
        const hadPrev = Object.prototype.hasOwnProperty.call(window, 'LOOKS');
        const prev = window.LOOKS;
        const script = document.createElement('script');
        script.src = dataJsUrl + (dataJsUrl.includes('?') ? '&' : '?') + '_cl=' + Date.now();
        script.async = true;

        const cleanup = () => {
            script.remove();
            if (hadPrev) window.LOOKS = prev;
            else {
                try { delete window.LOOKS; } catch (_) { window.LOOKS = undefined; }
            }
        };

        script.onload = () => {
            const data = Array.isArray(window.LOOKS) ? window.LOOKS : null;
            cleanup();
            if (!data) reject(new Error('Catalog data.js did not define LOOKS.'));
            else resolve(data);
        };
        script.onerror = () => {
            cleanup();
            reject(new Error(`Could not load ${dataJsUrl}. Make sure the catalog server is running.`));
        };
        document.head.appendChild(script);
    });
}

/**
 * Fetches (or script-loads) and indexes `data.js` from the catalog URL.
 * Results are cached in memory per URL unless `forceReload` is true.
 */
export async function loadCatalogIndex(catalogUrl, { forceReload = false } = {}) {
    const baseUrl = normalizeBaseUrl(catalogUrl);
    const dataJsUrl = new URL('data.js', baseUrl).href;

    if (!forceReload && catalogCache.has(dataJsUrl)) {
        return catalogCache.get(dataJsUrl).index;
    }

    let rawLooks = null;
    try {
        const res = await fetch(dataJsUrl, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        rawLooks = parseDataJsText(text);
    } catch (_) {
        // Local dev servers (e.g. 127.0.0.1:8787) often omit CORS headers: fall back to <script>
        rawLooks = await loadDataJsViaScript(dataJsUrl);
    }

    const index = buildCatalogIndex(rawLooks, baseUrl);
    catalogCache.set(dataJsUrl, { index, loadedAt: Date.now() });
    return index;
}

/**
 * Turns raw `LOOKS` into:
 * - `readyLooks`: full pre-styled looks (`L1`, `L2`, ...)
 * - `itemGroups`: individual items with color variants collapsed (`I1`, `I2`, ...)
 * - `byCode`: instant lookup from short LLM code (`L12`, `I42`, `I42.2`) to full data
 */
export function buildCatalogIndex(rawLooks, baseUrl = '') {
    const readyLooks = [];
    const itemGroups = [];
    const groupMap = new Map();
    const promptToGroup = new Map(); // cat|normalizedPrompt -> group
    const byCode = new Map();
    const tagCounts = new Map();

    let lookCounter = 0;

    // Index standalone `items` BEFORE outfit sheets so isolated garment photos
    // always win prompt deduplication over full-scene (`plain: true`) looks.
    const orderedLooks = [...(rawLooks || [])].sort((a, b) => {
        const aItem = String(a?.folder || '').toLowerCase() === 'items' ? 0 : 1;
        const bItem = String(b?.folder || '').toLowerCase() === 'items' ? 0 : 1;
        return aItem - bItem;
    });

    for (const raw of orderedLooks) {
        if (!raw || typeof raw !== 'object') continue;
        const regions = Array.isArray(raw.regions) ? raw.regions : [];
        if (regions.length === 0) continue;

        const folder = String(raw.folder || '').trim().toLowerCase();
        const isPlain = !!raw.plain;
        const tags = normTags(raw.tags);
        const audience = FOLDER_AUD[folder] || normAud(raw.audience);
        const fullImg = directImage(raw.image, baseUrl);
        const thumb = thumbUrl(fullImg, 480);
        const zoomImg = thumbUrl(fullImg, 1200);

        tags.forEach(t => tagCounts.set(t, (tagCounts.get(t) || 0) + 1));

        const normalizedRegions = regions.map(r => {
            const cat = legacyCat(r);
            const prompt = String(r.prompt || '').trim();
            const isUnder = folder === 'items' && tags.includes(UNDER_TAG) && UNDER_CATS.has(cat);
            const slotKey = isUnder ? `${cat}:under` : cat;
            const polys = Array.isArray(r.polygons) ? r.polygons : (Array.isArray(r.polygon) ? [r.polygon] : null);
            // `plain: true` looks are clean character illustrations without cutout circles,
            // so their region polygons are placeholder boxes and must NOT be cropped.
            const crop = (folder !== 'items' && !isPlain)
                ? computeRegionCrop(polys, Number(raw.width), Number(raw.height))
                : null;
            return { id: r.id || '', cat, slotKey, prompt, crop };
        }).filter(r => r.prompt);

        if (normalizedRegions.length === 0) continue;

        const isAppearanceOnly = normalizedRegions.every(r => APP_CATS.has(r.cat));

        // 1. Ready-made full look (outfits / men / kids folders, not single-item or appearance-only)
        if (folder !== 'items' && folder !== 'hair' && folder !== 'makeup' && !isAppearanceOnly) {
            lookCounter++;
            const code = `L${lookCounter}`;
            const sortedRegions = [...normalizedRegions].sort(
                (a, b) => SLOT_ORDER.indexOf(a.slotKey) - SLOT_ORDER.indexOf(b.slotKey)
            );
            const fullPrompt = sortedRegions
                .map(r => r.prompt.replace(/[.\s]+$/, ''))
                .filter(Boolean)
                .join('. ') + '.';
            const shortParts = sortedRegions
                .filter(r => OUTFIT_CATS.has(r.cat))
                .slice(0, 5)
                .map(r => shortenPrompt(r.prompt, 42));
            const title = String(raw.title || raw.id || code).trim();

            const entry = {
                kind: 'look',
                code,
                id: String(raw.id || code),
                title,
                folder,
                audience,
                tags,
                thumb,
                zoomImg,
                prompt: fullPrompt,
                shortSummary: shortParts.join('; '),
                searchBlob: `${title} ${tags.join(' ')} ${fullPrompt}`.toLowerCase(),
                regions: sortedRegions,
            };
            readyLooks.push(entry);
            byCode.set(code, entry);
        }

        // 2. Individual clothing items (grouped by color variant `look.group + cat`)
        for (const r of normalizedRegions) {
            if (!OUTFIT_CATS.has(r.cat)) continue;

            const promptKey = `${r.cat}|${r.prompt.replace(/\s+/g, ' ').trim().toLowerCase()}`;
            const existingByPrompt = promptToGroup.get(promptKey);
            if (existingByPrompt) {
                // Keep the higher-priority standalone photo, but inherit any extra audience/tags
                audience.forEach(a => { if (!existingByPrompt.audience.includes(a)) existingByPrompt.audience.push(a); });
                tags.forEach(t => { if (!existingByPrompt.tags.includes(t)) existingByPrompt.tags.push(t); });
                continue;
            }

            const groupKey = raw.group
                ? `g|${raw.group}|${r.cat}`
                : `s|${raw.id}:${r.id}`;

            let group = groupMap.get(groupKey);
            if (!group) {
                const idx = itemGroups.length + 1;
                group = {
                    kind: 'itemGroup',
                    code: `I${idx}`,
                    groupKey,
                    cat: r.cat,
                    slotKey: r.slotKey,
                    audience: [...audience],
                    tags: [...tags],
                    shortDesc: shortenPrompt(r.prompt, 64),
                    variants: [],
                    searchBlob: '',
                };
                groupMap.set(groupKey, group);
                itemGroups.push(group);
            } else {
                // Merge audience & tags across variants in the same color group
                audience.forEach(a => { if (!group.audience.includes(a)) group.audience.push(a); });
                tags.forEach(t => { if (!group.tags.includes(t)) group.tags.push(t); });
            }
            promptToGroup.set(promptKey, group);

            const varIdx = group.variants.length + 1;
            const variant = {
                kind: 'itemVariant',
                code: `${group.code}.${varIdx}`,
                groupCode: group.code,
                id: `${raw.id}:${r.id}`,
                cat: r.cat,
                slotKey: r.slotKey,
                color: String(raw.color || '').trim(),
                colorName: String(raw.colorName || '').trim(),
                lookTitle: String(raw.title || '').trim(),
                prompt: r.prompt,
                thumb: r.crop ? thumbUrl(fullImg, 1024) : thumb,
                zoomImg,
                crop: r.crop || null,
            };
            group.variants.push(variant);
            byCode.set(variant.code, { group, variant });
        }
    }

    // Finalize group search blobs and single-variant shorthand codes (I42 -> I42.1)
    for (const g of itemGroups) {
        byCode.set(g.code, { group: g, variant: g.variants[0] });
        const colorsText = g.variants.map(v => v.colorName).filter(Boolean).join(' ');
        const titlesText = g.variants[0]?.lookTitle || '';
        g.searchBlob = `${g.cat} ${titlesText} ${g.tags.join(' ')} ${colorsText} ${g.variants[0]?.prompt || ''}`.toLowerCase();
    }

    const availableTags = [...tagCounts.entries()]
        .filter(([tag, count]) => count >= 5 && tag !== 'вне образа')
        .sort((a, b) => b[1] - a[1])
        .map(([tag]) => tag);

    return {
        baseUrl,
        readyLooks,
        itemGroups,
        byCode,
        availableTags,
        stats: {
            looksCount: readyLooks.length,
            itemGroupsCount: itemGroups.length,
            totalVariants: itemGroups.reduce((s, g) => s + g.variants.length, 0),
        },
    };
}

/**
 * Local zero-token scoring & shortlisting based on the Stage 1 scene brief.
 * Selects a compact, high-relevance slice of ready looks + per-slot items.
 */
export function scoreAndShortlist(index, brief, mode = 'all') {
    const audience = ['women', 'men', 'kids'].includes(brief?.audience) ? brief.audience : 'women';
    const wantTags = normTags(brief?.tags || []);
    const wantKeywords = (Array.isArray(brief?.keywords) ? brief.keywords : [])
        .map(k => String(k || '').trim().toLowerCase())
        .filter(k => k.length >= 2);
    const wantSlotsRaw = (Array.isArray(brief?.slots) ? brief.slots : [])
        .map(s => String(s || '').trim().toLowerCase())
        .filter(s => OUTFIT_CATS.has(s));

    // Ensure enough core slots so the LLM can assemble complete outfits
    const slotSet = new Set(wantSlotsRaw);
    if (!slotSet.has('dress') && !slotSet.has('top')) {
        slotSet.add('top');
        slotSet.add('bottom');
    }
    if (slotSet.has('top') && !slotSet.has('bottom')) slotSet.add('bottom');
    if (slotSet.has('bottom') && !slotSet.has('top')) slotSet.add('top');
    if (!slotSet.has('shoes')) slotSet.add('shoes');
    if (audience !== 'men' && !slotSet.has('dress') && wantSlotsRaw.length < 4) slotSet.add('dress');

    const allowUnder = wantTags.includes(UNDER_TAG)
        || wantKeywords.some(k => /lingerie|underwear|swim|bikini|beach|бель|купаль|пляж/.test(k));
    const allowCosplay = wantTags.includes('косплей')
        || wantKeywords.some(k => /cosplay|uniform|anime|косплей|форм/.test(k));

    const scoreItem = (tags, searchBlob) => {
        let score = 0;
        for (const t of wantTags) {
            if (tags.includes(t)) score += 6;
        }
        for (const kw of wantKeywords) {
            if (searchBlob.includes(kw)) score += 3;
        }
        if (!allowUnder && tags.includes(UNDER_TAG)) score -= 12;
        if (!allowCosplay && tags.includes('косплей')) score -= 8;
        return score;
    };

    // 1. Shortlist ready-made looks
    let looks = [];
    if (mode !== 'custom') {
        looks = index.readyLooks
            .filter(l => l.audience.includes(audience))
            .map(l => ({ item: l, score: scoreItem(l.tags, l.searchBlob) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 14)
            .map(x => x.item);
    }

    // 2. Shortlist individual item groups per slot
    const itemsByCat = {};
    if (mode !== 'looks') {
        const orderedSlots = [...slotSet].sort((a, b) => SLOT_ORDER.indexOf(a) - SLOT_ORDER.indexOf(b));
        const perSlotCap = orderedSlots.length > 5 ? 8 : 10;

        for (const cat of orderedSlots) {
            const candidates = index.itemGroups
                .filter(g => g.cat === cat && g.audience.includes(audience))
                .map(g => ({ item: g, score: scoreItem(g.tags, g.searchBlob) }))
                .sort((a, b) => b.score - a.score)
                .slice(0, perSlotCap)
                .map(x => x.item);
            if (candidates.length > 0) {
                itemsByCat[cat] = candidates;
            }
        }
    }

    return { audience, looks, itemsByCat };
}

/**
 * Formats the shortlisted looks and deduplicated item groups into a compact,
 * low-token text block for the Stage 2 LLM prompt.
 */
export function formatShortlistForPrompt(shortlist) {
    const lines = [];

    if (shortlist.looks.length > 0) {
        lines.push('READY LOOKS (complete pre-styled outfits — pick by L-code):');
        for (const l of shortlist.looks) {
            const tagStr = l.tags.length ? ` [${l.tags.slice(0, 4).join(', ')}]` : '';
            lines.push(`${l.code} | ${l.title}${tagStr} — ${l.shortSummary}`);
        }
        lines.push('');
    }

    const cats = Object.keys(shortlist.itemsByCat);
    if (cats.length > 0) {
        lines.push('INDIVIDUAL ITEMS (combine compatible slots — pick by I-code; if colors are listed, pick the exact I#.N code):');
        for (const cat of cats) {
            lines.push(`[${cat}]`);
            for (const g of shortlist.itemsByCat[cat]) {
                if (g.variants.length > 1) {
                    const colorList = g.variants
                        .slice(0, 8)
                        .map(v => `${v.code}=${v.colorName || v.color || 'var'}`)
                        .join(', ');
                    lines.push(`${g.code} | ${g.shortDesc} (colors: ${colorList})`);
                } else {
                    lines.push(`${g.variants[0].code} | ${g.shortDesc}`);
                }
            }
        }
    }

    return lines.join('\n').trim();
}

/**
 * Resolves one LLM pick (`{ type: 'look'|'custom', title, reason, lookCode, itemCodes }`)
 * into a displayable & saveable outfit with full original prompts and thumbnails.
 */
export function assemblePickedOutfit(index, pick) {
    if (!pick || typeof pick !== 'object') return null;

    const type = pick.type === 'look' || pick.lookCode ? 'look' : 'custom';
    const title = String(pick.title || '').trim();
    const reason = String(pick.reason || '').trim();

    if (type === 'look') {
        const code = String(pick.lookCode || pick.code || '').trim().toUpperCase();
        const look = index.byCode.get(code);
        if (!look || look.kind !== 'look') return null;
        return {
            type: 'look',
            code: look.code,
            title: title || look.title,
            lookTitle: look.title,
            reason,
            description: look.prompt,
            thumb: look.thumb,
            zoomImg: look.zoomImg,
            tags: look.tags.slice(0, 4),
            items: [],
        };
    }

    const rawCodes = Array.isArray(pick.itemCodes) ? pick.itemCodes : [];
    const chosen = [];
    const seenGroups = new Set();

    for (const raw of rawCodes) {
        const code = String(raw || '').trim().toUpperCase();
        const found = index.byCode.get(code);
        if (!found || !found.variant || !found.group) continue;
        if (seenGroups.has(found.group.groupKey)) continue;
        seenGroups.add(found.group.groupKey);
        chosen.push({ group: found.group, variant: found.variant });
    }

    if (chosen.length === 0) return null;

    return buildCustomOutfitResult(chosen, title, reason);
}

/** Builds (or rebuilds after a user swaps a color variant) a custom outfit result. */
export function buildCustomOutfitResult(chosenEntries, title, reason) {
    const sorted = [...chosenEntries].sort(
        (a, b) => SLOT_ORDER.indexOf(a.variant.slotKey) - SLOT_ORDER.indexOf(b.variant.slotKey)
    );

    const description = sorted
        .map(x => x.variant.prompt.replace(/[.\s]+$/, ''))
        .filter(Boolean)
        .join('. ') + '.';

    const tagSet = new Set();
    sorted.forEach(x => x.group.tags.forEach(t => { if (t !== 'вне образа') tagSet.add(t); }));

    return {
        type: 'custom',
        title: title || 'Custom Catalog Look',
        reason,
        description,
        thumb: sorted[0]?.variant.thumb || '',
        zoomImg: sorted[0]?.variant.zoomImg || '',
        tags: [...tagSet].slice(0, 4),
        items: sorted.map(({ group, variant }) => ({
            code: variant.code,
            groupCode: group.code,
            cat: variant.cat,
            catLabel: CAT_LABELS[variant.cat] || variant.cat,
            color: variant.color,
            colorName: variant.colorName,
            thumb: variant.thumb,
            zoomImg: variant.zoomImg,
            crop: variant.crop || null,
            prompt: variant.prompt,
            group,
            variant,
            variants: group.variants,
        })),
    };
}

/** Rough token estimate (~4 chars/token) shown as a tiny diagnostic hint in the modal. */
export function estimateTokens(text) {
    return Math.max(1, Math.round(String(text || '').length / 3.8));
}
