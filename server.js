import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import fetch from 'node-fetch';
import dotenv from 'dotenv';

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

// Listen for client connections
io.on('connection', (socket) => {
    console.log('A client connected:', socket.id);

    if (latestVatsimData) {
        socket.emit('vatsim-data', latestVatsimData);
    }

    // Listen for any events and broadcast them
    socket.onAny((event, ...args) => {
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
            },
            body: JSON.stringify(req.body),
        });

        if (response.ok) {
            const data = await response.json();
            if (data !== false) {
                io.emit(`${data.facilityId}-flow`, data.runways); // Emit an event to all connected clients
                io.emit(`${data.facilityId}-atis`, req.body);
            }
        }

        res.status(200).send();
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

// Ping the VATSIM API now and then every 15 seconds. The timeout is shorter than the interval, so pings never overlap
pingVatsimApi();
setInterval(pingVatsimApi, VATSIM_POLL_INTERVAL_MS);

// Start the server on port 3000 (or any port you prefer)
const PORT = process.env.PORT || 3002;
httpServer.listen(PORT, () => {
    console.log(`Socket.IO server is running on port ${PORT}`);
});
