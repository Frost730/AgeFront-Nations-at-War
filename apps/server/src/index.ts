import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { getLocalIpAddress, getLocalIpCandidates } from './utils/ipHelper.js';
import { LobbyManager } from './lobby/lobbyManager.js';
import { setupSocketHandler } from './network/socketHandler.js';
import { ClientToServerEvents, ServerToClientEvents } from '@agefront/shared';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);

const isValidIpv4 = (host: string): boolean => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  return m.slice(1).every(octet => {
    const n = parseInt(octet, 10);
    return n >= 0 && n <= 255;
  });
};

// Origin validator: strict IPv4 RFC1918 & exact cloud hostname checks
export const isAllowedLanOrigin = (origin?: string): boolean => {
  if (!origin) return true; // Direct same-origin requests or native clients
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
    if (host.endsWith('.local') && /^[a-z0-9-]+\.local$/.test(host)) return true;

    if (isValidIpv4(host)) {
      const octets = host.split('.').map(n => parseInt(n, 10));
      if (octets[0] === 192 && octets[1] === 168) return true;
      if (octets[0] === 10) return true;
      if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
    }

    // Specific external hostname if deployed on cloud (prevent wildcard *.onrender.com hijack)
    if (process.env.RENDER_EXTERNAL_HOSTNAME && host === process.env.RENDER_EXTERNAL_HOSTNAME.toLowerCase()) return true;
    if (process.env.ALLOWED_ORIGINS?.split(',').map(s => s.trim().toLowerCase()).includes(host)) return true;

    return false;
  } catch {
    return false;
  }
};

// Security hardening: offline-safe CSP (no external CDN font requests)
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self' ws: wss: http: https:;"
  );
  next();
});

app.use(cors({
  origin: (origin, callback) => {
    if (isAllowedLanOrigin(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Cross-origin request blocked by LAN privacy policy'));
    }
  }
}));
app.use(express.json({ limit: '256kb' }));

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = '0.0.0.0';

export function resolvePublicHostAddress(port: number = PORT): string {
  const renderHost = process.env.RENDER_EXTERNAL_HOSTNAME?.trim();
  if (renderHost) {
    return `https://${renderHost}`;
  }
  return `http://${getLocalIpAddress()}:${port}`;
}

const lobbyManager = new LobbyManager(() => resolvePublicHostAddress(PORT));

// Cloud / monitoring health endpoint (returns real JSON 200)
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    uptimeSec: Math.round(process.uptime()),
    rooms: lobbyManager.getRoomCount(),
    memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024))
  });
});

// API endpoint for host network information (restricted to localhost, dynamically refreshed)
app.get('/api/info', (req, res) => {
  const remoteIp = req.socket.remoteAddress || '';
  const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp.endsWith('127.0.0.1');
  if (!isLoopback) {
    return res.status(403).json({ error: 'Access to host network information is restricted to localhost.' });
  }
  const ip = getLocalIpAddress();
  const candidates = getLocalIpCandidates().map(c => ({
    name: c.name,
    address: c.address,
    url: `http://${c.address}:${PORT}`
  }));
  res.json({
    ip,
    port: PORT,
    lanUrl: `http://${ip}:${PORT}`,
    localUrl: `http://localhost:${PORT}`,
    candidates
  });
});

// API endpoint for active match rooms
app.get('/api/rooms', (_req, res) => {
  res.json(lobbyManager.getActiveRoomsList());
});

// Ensure unknown /api/* routes return JSON 404 instead of SPA index.html
app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// Serve client static build
const clientDistPath = path.resolve(__dirname, '../../client/dist');
if (fs.existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(clientDistPath, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    const localIp = getLocalIpAddress();
    res.send(`
      <html>
        <head><title>Agefront: Nations at War</title></head>
        <body style="font-family: sans-serif; background: #0f172a; color: #f8fafc; padding: 40px; text-align: center;">
          <h1>Agefront: Nations at War — Server Running</h1>
          <p>Local URL: <a href="http://localhost:${PORT}" style="color: #38bdf8;">http://localhost:${PORT}</a></p>
          <p>LAN Address: <strong style="color: #4ade80;">http://${localIp}:${PORT}</strong></p>
          <p>Client build not yet compiled. Run <code>npm run build</code> to generate the client frontend.</p>
        </body>
      </html>
    `);
  });
}

// Initialize Socket.IO with LAN origin protection
const io = new Server<ClientToServerEvents, ServerToClientEvents>(server, {
  cors: {
    origin: (origin, callback) => {
      if (isAllowedLanOrigin(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Socket.IO connection blocked by LAN privacy policy'));
      }
    },
    methods: ['GET', 'POST']
  }
});

setupSocketHandler(io, lobbyManager);

let isShuttingDown = false;
const gracefulShutdown = (signal: string) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Server] Received ${signal}. Shutting down gracefully...`);
  io.emit('server:notice', 'Server is restarting. Active matches will close.');
  lobbyManager.shutdownAll();
  io.close(() => {
    server.close(() => {
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(0), 3000).unref();
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled promise rejection:', reason);
});

server.listen(PORT, HOST, () => {
  const localIp = getLocalIpAddress();
  console.log(`
==================================================================
           AGEFRONT: NATIONS AT WAR — LAN MULTIPLAYER
==================================================================
  Server Status: ONLINE
  Local Access:  http://localhost:${PORT}
  LAN Access:    ${resolvePublicHostAddress(PORT)} (local NIC: ${localIp})

  INSTRUCTIONS FOR LAN PLAY:
  1. Share the LAN Access URL above with friends on the same Wi-Fi/LAN.
  2. If friends cannot reach the page, ensure Windows Defender Firewall
     allows Node.js / port ${PORT}.
  3. To verify your IP on Windows, open Command Prompt and run 'ipconfig'.
==================================================================
  `);
});
