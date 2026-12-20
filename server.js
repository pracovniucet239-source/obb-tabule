const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');

const app = express();
const PORT = process.env.PORT || 3000;

const OEBB_GATE_URL = 'https://fahrplan.oebb.at/gate';

app.use(cors());
app.use(express.static('.'));
app.get('/favicon.ico', (req, res) => res.status(204).end());

const STATIONS = {
    'Wien Hbf': '8103000',
    'Wien Meidling': '8100514',
    'Salzburg Hbf': '8100002',
    'Innsbruck Hbf': '8100108',
    'Graz Hbf': '8100173',
    'Linz Hbf': '8100013'
};

const platformCache = new Map();

function getViennaDateTime() {
    const parts = new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Europe/Vienna',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(new Date());

    const getPart = (t) => parts.find(p => p.type === t)?.value || '00';
    return {
        dateStr: `${getPart('year')}${getPart('month')}${getPart('day')}`,
        timeStr: `${getPart('hour')}${getPart('minute')}${getPart('second')}`
    };
}

function readPlatformValue(val) {
    if (!val) return '';
    if (typeof val === 'string' || typeof val === 'number') {
        const s = String(val).trim();
        return s && s !== '-' ? s : '';
    }
    if (typeof val === 'object') {
        for (const k of ['txt', 'text', 'val', 'value', 'name', 'platform', 'pltf']) {
            if (val[k] !== undefined) {
                const s = readPlatformValue(val[k]);
                if (s) return s;
            }
        }
    }
    return '';
}

function extractPlatform(stop, type, j, common = {}) {
    const keys = type === 'ARR'
        ? [
            'aPltfR', 'aPltfS', 'aPlatfR', 'aPlatfS', 'aPlatfExt', 'aPltfExt',
            'aPlatf', 'aPltf', 'aPlatform', 'aPlatformR', 'aPlatformS',
            'dPltfR', 'dPltfS', 'dPlatfR', 'dPlatfS', 'dPlatfExt', 'dPltfExt',
            'dPlatf', 'dPltf', 'dPlatform', 'platform', 'track'
        ]
        : [
            'dPltfR', 'dPltfS', 'dPlatfR', 'dPlatfS', 'dPlatfExt', 'dPltfExt',
            'dPlatf', 'dPltf', 'dPlatform', 'dPlatformR', 'dPlatformS',
            'aPltfR', 'aPltfS', 'aPlatfR', 'aPlatfS', 'aPlatfExt', 'aPltfExt',
            'aPlatf', 'aPltf', 'aPlatform', 'platform', 'track'
        ];

    if (stop) {
        for (const key of keys) {
            const found = readPlatformValue(stop[key]);
            if (found) return found;
        }
    }

    if (j) {
        for (const key of ['platf', 'pltf', 'platform', 'dPltf', 'aPltf']) {
            const found = readPlatformValue(j[key]);
            if (found) return found;
        }
    }

    const commonArrays = [common.tcocL, common.himL, common.remL].filter(Array.isArray);
    for (const arr of commonArrays) {
        const sample = arr[0];
        if (sample && typeof sample === 'object' && ('platform' in sample || 'pltf' in sample)) {
            const idx = type === 'ARR' ? stop?.aPltfX : stop?.dPltfX;
            if (typeof idx === 'number' && arr[idx]) {
                const found = readPlatformValue(arr[idx]);
                if (found) return found;
            }
        }
    }

    return '-';
}

function isTramOrBus(name, prod) {
    const n = String(name || '').toLowerCase();
    const cls = String(prod?.cls || '');
    const catOutL = String(prod?.prodCtx?.catOutL || prod?.prodCtx?.catOutS || '').toLowerCase();

    if (/^(tram|bus|straßenbahn|ast|rufbus|ersatzverkehr|sev)\b/i.test(n.trim())) return true;
    if (/(tram|bus|straßenbahn)/i.test(catOutL)) return true;
    if (/^(rj|rjx|ice|ic|ec|en|d|wb|cjx|rex|r|s)\b/i.test(n.trim())) return false;
    if (cls && Number(cls) >= 6) return true;
    return false;
}

async function callHafas(svcReq) {
    const payload = {
        id: String(Date.now()),
        ver: "1.88",
        lang: "deu",
        ext: "OEBB.14",
        formatted: false,
        auth: { type: "AID", aid: "5vHavmuWPWIfetEe" },
        client: { id: "OEBB", type: "WEB", name: "webapp", l: "vs_webapp", v: 22001 },
        svcReqL: [svcReq]
    };

    const url = `${OEBB_GATE_URL}?rnd=${Date.now()}`;
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: JSON.stringify(payload)
    });

    const rawText = await response.text();
    try {
        return { ok: response.ok, status: response.status, data: JSON.parse(rawText) };
    } catch {
        console.log('ÖBB nevrátilo JSON, status:', response.status);
        return { ok: false, status: response.status, data: null };
    }
}

async function fetchPlatformFromJourneyDetail(jid, evaId, type) {
    if (!jid) return '-';

    const cached = platformCache.get(jid);
    if (cached && cached.expires > Date.now()) {
        return cached.platform;
    }

    try {
        const res = await callHafas({ meth: "JourneyDetails", req: { jid } });
        const stopL = res?.data?.svcResL?.[0]?.res?.jny?.stopL;

        let platform = '-';
        if (Array.isArray(stopL)) {
            const match = stopL.find(s => String(s?.location?.extId || s?.extId || '') === String(evaId));
            if (match) {
                platform = extractPlatform(match, type, null, res?.data?.svcResL?.[0]?.res?.common || {});
            }
        }

        platformCache.set(jid, { platform, expires: Date.now() + 5 * 60 * 1000 });
        return platform;
    } catch {
        return '-';
    }
}

app.get('/api/stationboard', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    const stationName = req.query.station || 'Wien Hbf';
    const type = req.query.type === 'arr' ? 'ARR' : 'DEP';
    const evaId = STATIONS[stationName] || req.query.evaId || '8103000';

    try {
        const { dateStr, timeStr } = getViennaDateTime();

        const { data } = await callHafas({
            meth: "StationBoard",
            req: {
                type,
                stbLoc: { extId: evaId },
                date: dateStr,
                time: timeStr,
                maxJny: 40,
                jnyFltrL: [{ type: "PROD", mode: "INC", value: 1023 }]
            }
        });

        const svcRes = data?.svcResL?.[0];
        const jnyL = svcRes?.res?.jnyL;
        if (!Array.isArray(jnyL) || jnyL.length === 0) {
            return res.json({ trains: [] });
        }

        const common = svcRes.res.common || {};
        const prodL = common.prodL || [];

        const trains = jnyL
            .map(j => {
                const prod = prodL[j.prodX] || {};
                const stop = j.stbStop || {};
                const name = (prod.name || '').trim();

                if (isTramOrBus(name, prod)) return null;

                const plannedTime = (type === 'DEP' ? stop.dTimeS : stop.aTimeS) || '000000';
                const realTime = (type === 'DEP' ? stop.dTimeR : stop.aTimeR) || plannedTime;

                const formatTime = (t) => {
                    const clean = String(t).replace(/\D/g, '');
                    return clean.length >= 4 ? `${clean.slice(0, 2)}:${clean.slice(2, 4)}` : '--:--';
                };

                let delay = 0;
                const pClean = String(plannedTime).replace(/\D/g, '');
                const rClean = String(realTime).replace(/\D/g, '');
                if (pClean.length >= 4 && rClean.length >= 4 && pClean !== rClean) {
                    const pMin = parseInt(pClean.slice(0, 2), 10) * 60 + parseInt(pClean.slice(2, 4), 10);
                    const rMin = parseInt(rClean.slice(0, 2), 10) * 60 + parseInt(rClean.slice(2, 4), 10);
                    delay = rMin - pMin;
                    if (delay < -720) delay += 1440;
                }

                return {
                    id: j.jid,
                    name,
                    category: prod.cls || '',
                    destination: j.dirTxt || '',
                    plannedTime: formatTime(plannedTime),
                    realTime: formatTime(realTime),
                    delay: delay > 0 ? delay : 0,
                    platform: extractPlatform(stop, type, j, common),
                    evaId,
                    date: j.date
                };
            })
            .filter(Boolean)
            .slice(0, 20);

        const missing = trains.filter(t => t.platform === '-').slice(0, 8);
        if (missing.length > 0) {
            await Promise.all(missing.map(async (t) => {
                const p = await fetchPlatformFromJourneyDetail(t.id, evaId, type);
                if (p !== '-') t.platform = p;
            }));
        }

        res.json({ station: stationName, evaId, trains });
    } catch (err) {
        console.error('Chyba při stahování tabule:', err);
        res.status(500).json({ error: 'Nepodařilo se načíst data z ÖBB.' });
    }
});

function buildFallbackFormation(trainName = '') {
    const upper = String(trainName).toUpperCase();

    if (upper.includes('RJ') || upper.includes('RJX')) {
        return [
            { number: '1116', type: 'LOCO', sector: 'A', firstClass: false, secondClass: false, isLoco: true },
            { number: '27', type: '1', sector: 'B', firstClass: true, secondClass: false },
            { number: '26', type: 'WR', sector: 'C', firstClass: true, secondClass: true, dining: true },
            { number: '25', type: '2', sector: 'D', firstClass: false, secondClass: true, quiet: true },
            { number: '24', type: '2', sector: 'E', firstClass: false, secondClass: true, bike: true },
            { number: '23', type: '2', sector: 'F', firstClass: false, secondClass: true, wheelchair: true }
        ];
    }

    if (upper.includes('IC') || upper.includes('EC') || upper.includes('ICE')) {
        return [
            { number: 'LOCO', type: 'LOCO', sector: 'A', firstClass: false, secondClass: false, isLoco: true },
            { number: '1', type: '1', sector: 'B', firstClass: true, secondClass: false },
            { number: '2', type: 'WR', sector: 'C', firstClass: true, secondClass: true, dining: true },
            { number: '3', type: '2', sector: 'D', firstClass: false, secondClass: true },
            { number: '4', type: '2', sector: 'E', firstClass: false, secondClass: true, bike: true }
        ];
    }

    return [
        { number: 'S/R', type: '2', sector: 'A', firstClass: false, secondClass: true, bike: true },
        { number: '2', type: '2', sector: 'B', firstClass: false, secondClass: true, wheelchair: true },
        { number: '3', type: '2', sector: 'C', firstClass: false, secondClass: true }
    ];
}

function findWagonsRecursive(node, depth = 0) {
    if (!node || depth > 5) return [];

    if (Array.isArray(node)) {
        const looksLikeWagons = node.length > 0 && node.some(item =>
            item && typeof item === 'object' && (
                'wagonNumber' in item ||
                'ord' in item ||
                'kind' in item ||
                'sector' in item ||
                'platformSector' in item ||
                'isLoco' in item
            )
        );
        if (looksLikeWagons) return node;

        for (const item of node) {
            const found = findWagonsRecursive(item, depth + 1);
            if (found.length > 0) return found;
        }
        return [];
    }

    if (typeof node === 'object') {
        const priorityKeys = ['formation', 'wagons', 'portions', 'trainSets', 'vehicles', 'train', 'data'];
        for (const key of priorityKeys) {
            if (key in node) {
                const found = findWagonsRecursive(node[key], depth + 1);
                if (found.length > 0) return found;
            }
        }
        for (const val of Object.values(node)) {
            const found = findWagonsRecursive(val, depth + 1);
            if (found.length > 0) return found;
        }
    }

    return [];
}

function normalizeWagons(rawWagons = []) {
    return rawWagons.map((w, idx) => {
        const kind = String(w.kind || w.type || w.category || '2').toUpperCase();
        const isLoco = kind.includes('LOCO') || kind.includes('TFZ') || Boolean(w.isLoco);
        const dining = Boolean(w.dining || w.restaurant || kind.includes('WR') || kind.includes('AR'));
        const firstClass = Boolean(w.firstClass || kind === '1' || kind.includes('A'));
        const secondClass = w.secondClass !== undefined ? Boolean(w.secondClass) : (!isLoco && !dining);

        return {
            number: String(w.ord || w.number || w.wagonNumber || idx + 1),
            type: isLoco ? 'LOCO' : (dining ? 'WR' : (firstClass && !secondClass ? '1' : '2')),
            sector: String(w.sector || w.platformSector || ''),
            firstClass,
            secondClass,
            dining,
            bike: Boolean(w.bike || w.bicycle),
            wheelchair: Boolean(w.wheelchair || w.prm),
            quiet: Boolean(w.quiet || w.silent),
            isLoco
        };
    });
}

async function fetchJsonWithTimeout(url, timeoutMs = 4500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const resp = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'application/json, text/plain, */*',
                'Referer': 'https://live.oebb.at/'
            }
        });
        const text = await resp.text();
        let json = null;
        try {
            json = JSON.parse(text);
        } catch {
            json = null;
        }
        return { ok: resp.ok, status: resp.status, json };
    } catch (err) {
        return { ok: false, status: 0, error: err?.name === 'AbortError' ? 'timeout' : 'fetch_error', json: null };
    } finally {
        clearTimeout(timer);
    }
}

app.get('/api/formation', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { trainName, evaId, date } = req.query;

    const trainNumberMatch = (trainName || '').match(/\d+/);
    const trainNum = trainNumberMatch ? trainNumberMatch[0] : '';

    const candidateUrls = [
        trainNum && evaId
            ? `https://live.oebb.at/backend/info?trainNr=${trainNum}&station=${encodeURIComponent(evaId)}&date=${encodeURIComponent(date || '')}`
            : null,
        trainNum && evaId
            ? `https://live.oebb.at/backend/info?trainNr=${trainNum}&evaId=${encodeURIComponent(evaId)}`
            : null,
        trainNum
            ? `https://live.oebb.at/backend/info?trainNr=${trainNum}`
            : null
    ].filter(Boolean);

    let wagons = [];
    let source = 'schematic-fallback';
    let diagnostic = 'no_train_number';

    for (const url of candidateUrls) {
        const attempt = await fetchJsonWithTimeout(url);
        if (!attempt.ok || !attempt.json) {
            diagnostic = attempt.error || `http_${attempt.status}`;
            console.log(`[formation] ${trainName} -> ${url} selhalo (${diagnostic})`);
            continue;
        }

        const rawWagons = findWagonsRecursive(attempt.json);
        if (Array.isArray(rawWagons) && rawWagons.length > 0) {
            wagons = normalizeWagons(rawWagons);
            source = 'oebb-live';
            diagnostic = 'ok';
            break;
        }

        diagnostic = 'no_wagons_in_payload';
        console.log(`[formation] ${trainName} -> ${url} vrátil 200, ale bez vozů`);
    }

    const isFallback = wagons.length === 0;
    if (isFallback) {
        wagons = buildFallbackFormation(trainName);
        source = 'schematic-fallback';
    }

    res.json({
        trainName,
        hasLiveFormation: !isFallback,
        isFallback,
        source,
        diagnostic,
        wagons
    });
});

app.listen(PORT, () => {
    console.log(`✅ ÖBB Proxy server běží na portu ${PORT}`);
});
