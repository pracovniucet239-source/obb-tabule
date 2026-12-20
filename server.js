const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');

const app = express();
const PORT = 3000;

const OEBB_GATE_URL = 'https://fahrplan.oebb.at/gate';

app.use(cors());
app.use(express.static('.'));

const STATIONS = {
    'Wien Hbf': '8103000',
    'Wien Meidling': '8100514',
    'Salzburg Hbf': '8100002',
    'Innsbruck Hbf': '8100108',
    'Graz Hbf': '8100173',
    'Linz Hbf': '8100013',
    'Břeclav': '5457076'
};

// Jednoduchá cache pro nástupiště z JourneyDetail (klíč: jid, hodnota: { platform, expires })
const platformCache = new Map();
let loggedDebugOnce = false;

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
            'dPltfR', 'dPltfS', 'dPlatfR', 'dPltfS', 'dPlatfExt', 'dPltfExt',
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

    // Zkusit případné pole nástupišť v common (pokud existuje)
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
        const res = await callHafas({
            meth: "JourneyDetails",
            req: { jid }
        });

        const stopL = res?.data?.svcResL?.[0]?.res?.common?.locL
            ? null
            : res?.data?.svcResL?.[0]?.res?.jny?.stopL;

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
        const dateStr = `${getPart('year')}${getPart('month')}${getPart('day')}`;
        const timeStr = `${getPart('hour')}${getPart('minute')}${getPart('second')}`;

        const { data } = await callHafas({
            meth: "StationBoard",
            req: {
                type: type,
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
                    date: j.date,
                    _stop: stop
                };
            })
            .filter(Boolean)
            .slice(0, 20);

        // Pokud nástupiště chybí, zkusíme dohledat přes JourneyDetails u prvních 8 vlaků
        const missingCount = trains.filter(t => t.platform === '-').length;
        if (missingCount > 0) {
            const toLookup = trains.filter(t => t.platform === '-').slice(0, 8);
            await Promise.all(
                toLookup.map(async (t) => {
                    const p = await fetchPlatformFromJourneyDetail(t.id, evaId, type);
                    if (p !== '-') t.platform = p;
                })
            );
        }

        if (!loggedDebugOnce && trains.length > 0 && trains.every(t => t.platform === '-')) {
            loggedDebugOnce = true;
            console.log('DEBUG stbStop[0]:', JSON.stringify(trains[0]._stop));
            console.log('DEBUG common keys:', Object.keys(common));
        }

        const cleanTrains = trains.map(({ _stop, ...rest }) => rest);
        res.json({ station: stationName, evaId, trains: cleanTrains });
    } catch (err) {
        console.error('Chyba při stahování tabule:', err);
        res.status(500).json({ error: 'Nepodařilo se načíst data z ÖBB.' });
    }
});

app.get('/api/formation', async (req, res) => {
    const { trainName, evaId, date } = req.query;

    try {
        const trainNumberMatch = (trainName || '').match(/\d+/);
        const trainNum = trainNumberMatch ? trainNumberMatch[0] : '';
        let wagons = [];

        if (trainNum && evaId) {
            const liveUrl = `https://live.oebb.at/backend/info?trainNr=${trainNum}&station=${evaId}&date=${date || ''}`;
            const liveRes = await fetch(liveUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            if (liveRes.ok) {
                const liveData = await liveRes.json();
                if (liveData?.formation?.wagons) {
                    wagons = liveData.formation.wagons.map(w => ({
                        number: w.ord || w.number || '',
                        type: w.kind || '2',
                        sector: w.sector || '',
                        firstClass: Boolean(w.firstClass),
                        secondClass: w.secondClass !== false,
                        dining: Boolean(w.dining),
                        bike: Boolean(w.bike),
                        wheelchair: Boolean(w.wheelchair),
                        quiet: Boolean(w.quiet),
                        isLoco: w.kind === 'LOCO' || w.kind === 'TFZ'
                    }));
                }
            }
        }

        res.json({
            trainName,
            hasLiveFormation: wagons.length > 0,
            wagons,
            vagonWebUrl: trainNum ? `https://www.vagonweb.cz/razeni/vlak.php?zeme=OEBB&cislo=${trainNum}&rok=2026` : null
        });
    } catch (err) {
        console.error('Chyba při stahování řazení:', err);
        res.status(500).json({ error: 'Chyba při načítání řazení.' });
    }
});

app.listen(PORT, () => {
    console.log(`✅ ÖBB Proxy server běží na http://localhost:${PORT}`);
});
