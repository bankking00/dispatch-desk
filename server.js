
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createEngine } from './engine.js';

// Application configuration
const PORT = Number(process.env.PORT || 3000);
const HOST = '127.0.0.1';
const DB_PATH = process.env.DB_PATH || 'dispatch.sqlite';
const MAX_BODY_SIZE = 20_000;
const ROUTING_INTERVAL = 500;

const engine = createEngine(DB_PATH);

// Supported static assets
const assets = {
    '/': ['index.html', 'text/html'],
    '/app.js': ['app.js', 'text/javascript'],
    '/style.css': ['style.css', 'text/css']
};

// Send a JSON response.
function send(res, status, data) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });

    res.end(JSON.stringify(data));
}

// Parse and validate the request body.
async function body(req) {
    const chunks = [];
    let size = 0;

    for await (const chunk of req) {
        size += chunk.length;

        if (size > MAX_BODY_SIZE) {
            throw Object.assign(
                new Error('Request too large'),
                { status: 413 }
            );
        }

        chunks.push(chunk);
    }

    const raw = Buffer.concat(chunks).toString('utf8');

    try {
        const data = JSON.parse(raw || '{}');

        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error('Invalid request body');
        }

        return data;
    } catch {
        throw Object.assign(
            new Error('Invalid JSON request body'),
            { status: 400 }
        );
    }
}

// Serve static frontend files.
async function serveAsset(res, file, type) {
    const content = await readFile(
        new URL(`./public/${file}`, import.meta.url)
    );

    res.writeHead(200, {
        'Content-Type': `${type}; charset=utf-8`
    });

    res.end(content);
}

// Handle API and frontend requests.
async function handleRequest(req, res) {
    const path = new URL(
        req.url,
        `http://${HOST}`
    ).pathname;

    const method = req.method;

    // Retrieve the current application state.
    if (method === 'GET' && path === '/api/state') {
        return send(res, 200, engine.snapshot());
    }

    // Create a task and optionally submit it for routing.
    if (method === 'POST' && path === '/api/tasks') {
        const input = await body(req);
        const task = engine.create(input);

        return send(res, 201, task);
    }

    // Execute an operator or contributor action.
    const match = path.match(
        /^\/api\/tasks\/([\w-]+)\/actions$/
    );

    if (method === 'POST' && match) {
        const taskId = match[1];
        const input = await body(req);
        const task = engine.act(taskId, input);

        return send(res, 200, task);
    }

    // Serve the frontend.
    if (method === 'GET' && Object.hasOwn(assets, path)) {
        const [file, type] = assets[path];

        return serveAsset(res, file, type);
    }

    return send(res, 404, {
        error: 'Not found'
    });
}

// HTTP server with centralized error handling.
const server = http.createServer(async (req, res) => {
    try {
        await handleRequest(req, res);
    } catch (error) {
        if (!error.status) {
            console.error('Request failed:', error);
        }

        if (res.headersSent) {
            res.destroy();
            return;
        }

        send(res, error.status || 500, {
            error: error.status
                ? error.message
                : 'Unexpected server error'
        });
    }
});

// Process persisted routing responses independently
// of incoming HTTP requests.
const timer = setInterval(() => {
    try {
        engine.tick();
    } catch (error) {
        console.error('Routing worker failed:', error);
    }
}, ROUTING_INTERVAL);

// Handle server startup failures.
server.on('error', error => {
    clearInterval(timer);
    engine.close();

    if (error.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use.`);
    } else {
        console.error('Server error:', error);
    }

    process.exit(1);
});

// Gracefully stop the worker and close the database.
let shuttingDown = false;

function shutdown(signal) {
    if (shuttingDown) return;

    shuttingDown = true;

    console.log(`\nReceived ${signal}. Shutting down...`);

    clearInterval(timer);

    server.close(() => {
        engine.close();

        console.log('Server and database closed.');

        process.exit(0);
    });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => shutdown(signal));
}

// Start the application.
server.listen(PORT, HOST, () => {
    console.log(`Dispatch Desk: http://${HOST}:${PORT}`);
    console.log(`Database: ${DB_PATH}`);
    console.log(`Routing worker: active`);
});
