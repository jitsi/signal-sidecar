'use strict';

// Focused regression test for issue #30: the log must say when the health
// dampening period ends and the sidecar starts reporting healthy again.
// This repository has no test runner, so this uses only node builtins and
// exercises the built app against fake jicofo/prosody services as described
// in AGENTS.md. Run `npm run build` first, or use `npm run test:healthdamped`.

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..', 'dist', 'app.js');
const RECOVERY_MESSAGE = 'health dampening period ended: reporting healthy again';
const POLLING_INTERVAL = 1;
const DAMPENING_INTERVAL = 3;
const WAIT_TIMEOUT_MS = 15000;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = http.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            server.close(() => resolve(port));
        });
    });
}

function httpGet(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = '';
            res.on('data', (chunk) => (body += chunk.toString()));
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

async function waitFor(predicate, label) {
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
        let ready = false;
        try {
            ready = await predicate();
        } catch (err) {
            // The app may not be listening yet, or may be restarting a request.
        }
        if (ready) {
            return;
        }
        await sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
}

async function main() {
    let servicesHealthy = true;
    const fakeSignalNode = http.createServer((req, res) => {
        if (!servicesHealthy) {
            res.writeHead(500);
            res.end('unhealthy');
            return;
        }
        if (req.url === '/stats') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"participants": 0, "conferences": 0}');
            return;
        }
        res.writeHead(200);
        res.end('ok');
    });
    await new Promise((resolve) => fakeSignalNode.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${fakeSignalNode.address().port}`;

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal-sidecar-healthdamped-'));
    const statusPath = path.join(tempDir, 'shard-status');
    fs.writeFileSync(statusPath, 'ready');
    const httpPort = await freePort();
    const tcpPort = await freePort();

    const child = spawn(process.execPath, [APP], {
        env: {
            ...process.env,
            JICOFO_ORIG: origin,
            PROSODY_ORIG: origin,
            STATUS_PATH: statusPath,
            HTTP_PORT: String(httpPort),
            TCP_PORT: String(tcpPort),
            POLLING_INTERVAL: String(POLLING_INTERVAL),
            HEALTH_DAMPENING_INTERVAL: String(DAMPENING_INTERVAL),
            DRAIN_GRACE_INTERVAL: String(DAMPENING_INTERVAL + 1),
            DAMPENING_REPORTS_DRAIN: 'true',
            METRICS: 'false',
            LOG_LEVEL: 'info',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk.toString()));
    child.stderr.on('data', (chunk) => (output += chunk.toString()));

    const messages = () =>
        output
            .split('\n')
            .filter(Boolean)
            .map((line) => {
                try {
                    return JSON.parse(line).message;
                } catch (err) {
                    return line;
                }
            });
    const healthUrl = `http://127.0.0.1:${httpPort}/signal/health`;
    const reportUrl = `http://127.0.0.1:${httpPort}/signal/report`;

    try {
        await waitFor(
            () => messages().some((message) => message.startsWith(`signal-sidecar http listener started on: ${httpPort}`)),
            'app http listener',
        );

        // A healthy poll must happen first so the unhealthy transition is real.
        await waitFor(async () => (await httpGet(healthUrl)).status === 200, 'initial healthy report');

        // A forced unhealthy status file is a hard down, so it bypasses drain grace.
        fs.writeFileSync(statusPath, 'unhealthy');
        await waitFor(
            () => messages().includes('signal node state changed from healthy to unhealthy'),
            'unhealthy transition log',
        );

        // Recover. The poll says healthy, but the reported health stays damped.
        fs.writeFileSync(statusPath, 'ready');
        await waitFor(
            () => messages().includes('signal node state changed from unhealthy to healthy'),
            'polled healthy transition log',
        );
        await waitFor(async () => (await httpGet(healthUrl)).status === 503, 'damped unhealthy report');

        const dampedReport = await httpGet(reportUrl);
        assert.strictEqual(JSON.parse(dampedReport.body).healthdamped, true, 'expected a healthdamped report');
        assert.ok(
            !messages().includes(RECOVERY_MESSAGE),
            'the healthy-again message must not be logged while still healthdamped',
        );

        // Once the dampening interval expires, the report is healthy and the
        // transition must be logged exactly once.
        await waitFor(async () => (await httpGet(healthUrl)).status === 200, 'healthy report after dampening');
        await sleep(100);

        const recoveryLogs = messages().filter((message) => message === RECOVERY_MESSAGE);
        assert.strictEqual(recoveryLogs.length, 1, `expected one recovery log line, found ${recoveryLogs.length}`);
        console.log('PASS: healthdamped recovery is logged when reporting healthy again');
    } finally {
        child.kill('SIGTERM');
        fakeSignalNode.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
