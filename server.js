import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import fetch from 'node-fetch';
import dotenv from 'dotenv';
import { createHmac } from 'crypto';

dotenv.config();

const IDS_URL = process.env.IDS_URL || 'http://localhost:3001';
console.log('IDS_URL:', IDS_URL);

// Create an Express application
const app = express();
app.use(express.json()); // Middleware to parse JSON bodies

// Create an HTTP server and attach the Express app
const httpServer = createServer(app);

// Create a Socket.IO server and attach it to the HTTP server
const io = new Server(httpServer, {
    cors: {
        origin: IDS_URL, // Adjust this as needed for security in production
    },
});

const VATSIM_DATA_URL = 'https://data.vatsim.net/v3/vatsim-data.json';
const VATSIM_POLL_INTERVAL_MS = 15000;
const VATSIM_REQUEST_TIMEOUT_MS = 10000;

// The last VATSIM data that was sent to the clients, so that new clients do not have to wait for the next update
let latestVatsimData = null;

// The last ATIS of each airport that vATIS sent, for clients that connect before the VATSIM data has it.
// After ten minutes, the IDS uses the VATSIM data anyway
const recentAtis = new Map();
const RECENT_ATIS_MS = 10 * 60 * 1000;
const MAX_RECENT_ATIS = 100;
const ATIS_TYPES = ['combined', 'departure', 'arrival'];

const isAtis = ({ facility, atisType } = {}) => /^[A-Z0-9]{4}$/.test(facility) && ATIS_TYPES.includes(atisType);

const rememberAtis = (atis) => {
    const key = `${atis.facility}-${atis.atisType}`;
    recentAtis.delete(key); // Maps keep insertion order, so the first key is the oldest
    recentAtis.set(key, { atis, receivedDuring: latestVatsimData?.general.update_timestamp, receivedAt: Date.now() });
    if (recentAtis.size > MAX_RECENT_ATIS) {
        recentAtis.delete(recentAtis.keys().next().value);
    }
};

const getRecentAtis = () => [...recentAtis.values()]
    .filter(({ receivedAt }) => Date.now() - receivedAt < RECENT_ATIS_MS)
    .map(({ atis, receivedDuring }) => ({ atis, receivedDuring }));

const VNAS_DATA_URL = 'https://live.env.vnas.vatsim.net/data-feed/controllers.json';
// ZDC and the ARTCCs around it
const VNAS_ARTCCS = ['ZDC', 'ZNY', 'ZOB', 'ZID', 'ZTL', 'ZJX', 'ZBW'];

// The positions and sectors of ZDC, which rarely change. About 1 MB, so only the sector names are kept
const VNAS_FACILITIES_URL = 'https://data-api.vnas.vatsim.net/api/artccs/ZDC';
const VNAS_FACILITIES_INTERVAL_MS = 24 * 60 * 60 * 1000;
const VNAS_FACILITIES_RETRY_MS = 5 * 60 * 1000;

// Per TRACON, the names of the sectors by their code, e.g. { PCT: { '1S': 'BWIFS' } }
let vnasSectorNames = null;
let latestVnasData = null;
let vnasEtag = null;
// When vNAS last answered. Its data has a timestamp too, but that one only moves when a controller changes something
let vnasCheckedAt = null;

// OIS gives the release times of the IDS. Its change notifications only say what changed, so the IDS fetches the releases
// itself (/api/ois/sync), and the clients refresh when a time changed
const OIS_API_URL = process.env.OIS_API_URL;
const OIS_API_TOKEN = process.env.OIS_API_TOKEN;
const OIS_TOPICS = ['flow.release', 'flow.cfr', 'tmu.gdp'];
// Proves to the IDS that this server knows the OIS token, without sending it
const OIS_SYNC_KEY = OIS_API_TOKEN ? createHmac('sha256', OIS_API_TOKEN).update('ids-ois-sync').digest('hex') : null;
// Notifications usually come in bursts, e.g. when a TMU moves several releases
const OIS_SYNC_DELAY_MS = 2000;
// In case a notification is lost, e.g. while reconnecting
const OIS_FALLBACK_SYNC_MS = 60 * 1000;
const OIS_MAX_RETRY_MS = 60 * 1000;

// For the status line: whether notifications arrive, and what the IDS last found wrong with OIS
let oisStatus = null;

// The data that this server gets from VATSIM, vNAS and OIS. The IDS pages still send refresh-release themselves
const SERVER_EVENTS = new Set(['recent-atis', 'vatsim-data', 'vnas-data', 'vnas-checked', 'ois-status']);

// Listen for client connections
io.on('connection', (socket) => {
    console.log('A client connected:', socket.id);

    // Before the VATSIM data, so that the first thing a page shows is the current ATIS, and not a change to it
    const recent = getRecentAtis();
    if (recent.length > 0) {
        socket.emit('recent-atis', recent);
    }
    if (latestVatsimData) {
        socket.emit('vatsim-data', latestVatsimData);
    }
    if (latestVnasData) {
        socket.emit('vnas-data', latestVnasData);
        socket.emit('vnas-checked', vnasCheckedAt);
    }
    if (oisStatus) {
        socket.emit('ois-status', oisStatus);
    }

    // Listen for any events and broadcast them, except the ones only this server sends, so a client cannot fake them
    socket.onAny((event, ...args) => {
        if (SERVER_EVENTS.has(event) || event.endsWith('-atis')) {
            console.warn(`Ignored event ${event} from client ${socket.id}`);
            return;
        }
        console.log(`Received event: ${event} with args:`, args);
        io.emit(event, ...args); // Broadcast the event to all connected clients
    });

    // Handle client disconnection
    socket.on('disconnect', () => {
        console.log('A client disconnected:', socket.id);
    });
});

// Define the API route
app.post('/api/vatis/flow', async (req, res) => {
    try {
        const response = await fetch(`${IDS_URL}/api/vatis/flow`, {
            cache: 'no-store',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                // vATIS signs its updates, and the IDS checks that
                ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
            },
            body: JSON.stringify(req.body),
        });

        if (response.ok) {
            const data = await response.json();
            if (data !== false) {
                io.emit(`${data.facilityId}-flow`, data.runways); // Emit an event to all connected clients
            }
            // The IDS answers false when it does not change the flow (no such preset, or auto flow is off). The ATIS is
            // still the current one
            if (isAtis(req.body)) {
                rememberAtis(req.body);
                io.emit(`${req.body.facility}-atis`, req.body);
            }
        }

        // The IDS refuses updates that vATIS did not sign, so nothing went out to the clients
        res.status(response.status === 401 ? 401 : 200).send();
    } catch (error) {
        console.error('Error forwarding data:', error);
        res.status(500).json({ message: 'Error forwarding data', error });
    }
});

// The full feed is close to 1 MB (mostly pilots), so only forward what the IDS uses.
// Keep in sync with types/vatsim.ts in the IDS.
const pickVatsimData = (data) => ({
    general: {
        update_timestamp: data.general.update_timestamp,
    },
    controllers: data.controllers.map(({ callsign, frequency, facility }) => ({ callsign, frequency, facility })),
    atis: data.atis.map(({ callsign, atis_code, text_atis }) => ({ callsign, atis_code, text_atis })),
});

// Function to ping the VATSIM API
const pingVatsimApi = async () => {
    try {
        const response = await fetch(VATSIM_DATA_URL, {
            signal: AbortSignal.timeout(VATSIM_REQUEST_TIMEOUT_MS),
        });
        if (response.ok) {
            const data = pickVatsimData(await response.json());

            // VATSIM does not publish on our schedule, so do not send the same data twice
            if (data.general.update_timestamp !== latestVatsimData?.general.update_timestamp) {
                latestVatsimData = data;
                io.emit('vatsim-data', data);
            }
        } else {
            console.error('Error fetching VATSIM API data:', response.statusText);
        }
    } catch (error) {
        console.error('Error pinging VATSIM API:', error);
    }
};

const pickSectorNames = (facility, names = {}) => {
    const { tcps, areas } = facility.starsConfiguration ?? {};

    if (tcps && areas) {
        names[facility.id] = {};
        for (const { name, callsign, starsConfiguration } of facility.positions) {
            const tcp = tcps.find(({ id }) => id === starsConfiguration?.tcpId);
            // Combined, guard and TMU positions use the code of a real sector
            if (!tcp || callsign.endsWith('_TMU') || /\[.*]$|guard/i.test(name)) continue;
            names[facility.id][`${tcp.subset}${tcp.sectorId}`] ??= name;
        }
    }

    facility.childFacilities?.forEach((child) => pickSectorNames(child, names));
    return names;
};

const loadVnasSectorNames = async () => {
    let retryIn = VNAS_FACILITIES_RETRY_MS;
    try {
        const response = await fetch(VNAS_FACILITIES_URL, {
            signal: AbortSignal.timeout(VATSIM_REQUEST_TIMEOUT_MS),
        });
        if (response.ok) {
            vnasSectorNames = pickSectorNames((await response.json()).facility);
            vnasEtag = null; // Read the feed again, even if it did not change
            retryIn = VNAS_FACILITIES_INTERVAL_MS;
        } else {
            console.error('Error fetching vNAS facilities:', response.statusText);
        }
    } catch (error) {
        console.error('Error loading vNAS facilities:', error);
    }
    setTimeout(loadVnasSectorNames, retryIn);
};

// The names of all sectors that a TRACON position has, or null if they are not known
const getCoveredSectors = (facilityId, starsData) => {
    const names = vnasSectorNames?.[facilityId];
    if (!names || !starsData?.assumedTcps) return null;
    return starsData.assumedTcps.map((code) => names[code]).filter(Boolean);
};

// One entry per open position. Controllers have several when they also cover other facilities.
// Keep in sync with types/vnas.ts in the IDS.
const pickVnasData = (data) => ({
    positions: data.controllers
        .filter(({ artccId, isActive, isObserver }) => isActive && !isObserver && VNAS_ARTCCS.includes(artccId))
        .flatMap(({ positions, loginTime, vatsimData: { cid, callsign } }) => {
            const primary = positions.find(({ isPrimary }) => isPrimary);

            return positions
                .filter(({ isActive }) => isActive)
                .map(({ facilityId, positionName, defaultCallsign, frequency, isPrimary, starsData }) => ({
                    cid,
                    callsign,
                    loginTime,
                    facilityId,
                    name: positionName,
                    defaultCallsign,
                    frequency,
                    coveredBy: isPrimary ? null : primary?.positionName ?? callsign,
                    covers: getCoveredSectors(facilityId, starsData),
                }));
        }),
});

// Function to ping the vNAS API
const pingVnasApi = async () => {
    try {
        const response = await fetch(VNAS_DATA_URL, {
            headers: vnasEtag ? { 'If-None-Match': vnasEtag } : {},
            signal: AbortSignal.timeout(VATSIM_REQUEST_TIMEOUT_MS),
        });

        if (response.ok) {
            const data = pickVnasData(await response.json());
            vnasEtag = response.headers.get('etag');

            // Most changes are about controllers that the IDS does not show
            if (JSON.stringify(data) !== JSON.stringify(latestVnasData)) {
                latestVnasData = data;
                io.emit('vnas-data', data);
            }
        } else if (response.status !== 304) { // 304: nothing changed
            console.error('Error fetching vNAS API data:', response.statusText);
            return;
        }

        vnasCheckedAt = new Date().toISOString();
        io.emit('vnas-checked', vnasCheckedAt);
    } catch (error) {
        console.error('Error pinging vNAS API:', error);
    }
};

const setOisStatus = (change) => {
    const status = { connected: false, problem: null, ...oisStatus, ...change };
    if (JSON.stringify(status) !== JSON.stringify(oisStatus)) {
        oisStatus = status;
        io.emit('ois-status', status);
    }
};

const syncOisReleases = async () => {
    try {
        const response = await fetch(`${IDS_URL}/api/ois/sync`, {
            method: 'POST',
            headers: { 'x-ois-sync-key': OIS_SYNC_KEY },
            // The IDS waits a few seconds between syncs, and each one asks OIS once per airport
            signal: AbortSignal.timeout(30 * 1000),
        });
        if (!response.ok) {
            console.error('Error syncing OIS releases:', response.status, response.statusText);
            // e.g. 401 when the IDS has another OIS token: changes made in OIS no longer reach the IDS. SYNC is one of the
            // IDS's problem codes (OisProblem in types/release.ts)
            setOisStatus({ problem: 'SYNC' });
            return;
        }
        const { changed, problem } = await response.json();
        setOisStatus({ problem: problem ?? null });
        if (changed) {
            io.emit('refresh-release');
        }
    } catch (error) {
        console.error('Error syncing OIS releases:', error.message);
    }
};

let oisSyncTimeout = null;
const scheduleOisSync = () => {
    clearTimeout(oisSyncTimeout);
    oisSyncTimeout = setTimeout(syncOisReleases, OIS_SYNC_DELAY_MS);
};

let oisRetryMs = 1000;
const connectToOis = () => {
    // OIS takes the token as a subprotocol, which Node's built-in WebSocket can send
    const oisSocket = new WebSocket(`${OIS_API_URL.replace(/^http/, 'ws').replace(/\/+$/, '')}/api/v1/ws`,
        ['ois.v1', `ois.bearer.${OIS_API_TOKEN}`]);

    oisSocket.addEventListener('open', () => {
        oisRetryMs = 1000;
        oisSocket.send(JSON.stringify({ subscribe: OIS_TOPICS }));
        setOisStatus({ connected: true });
        // Notifications sent while disconnected are lost
        scheduleOisSync();
    });
    oisSocket.addEventListener('message', (event) => {
        try {
            const { topic } = JSON.parse(event.data);
            if (OIS_TOPICS.includes(topic)) {
                scheduleOisSync();
            }
        } catch {
            // Not a notification
        }
    });
    oisSocket.addEventListener('close', () => {
        setOisStatus({ connected: false });
        // Up to a minute apart, with jitter, so that a restart of OIS is not hit by every client at once
        const delay = oisRetryMs * (0.5 + Math.random());
        oisRetryMs = Math.min(oisRetryMs * 2, OIS_MAX_RETRY_MS);
        setTimeout(connectToOis, delay);
    });
    // A close event follows every error
    oisSocket.addEventListener('error', (event) => {
        console.error('OIS websocket error:', event.message || event.type);
    });
};

if (OIS_API_URL && OIS_API_TOKEN) {
    connectToOis();
    syncOisReleases();
    setInterval(syncOisReleases, OIS_FALLBACK_SYNC_MS);
}

// Ping both APIs now and then every 15 seconds. The timeout is shorter than the interval, so pings never overlap
pingVatsimApi();
setInterval(pingVatsimApi, VATSIM_POLL_INTERVAL_MS);
loadVnasSectorNames().then(pingVnasApi);
setInterval(pingVnasApi, VATSIM_POLL_INTERVAL_MS);

// Start the server on port 3000 (or any port you prefer)
const PORT = process.env.PORT || 3002;
httpServer.listen(PORT, () => {
    console.log(`Socket.IO server is running on port ${PORT}`);
});
