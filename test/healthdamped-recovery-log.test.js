'use strict';

// Regression tests for issue #30: the log must say when the health dampening
// interval or the drain grace period ends and the sidecar reports healthy
// again. Uses only node builtins and exercises the built app against a fake
// jicofo/prosody service, as described in AGENTS.md. Run `npm run build`
// first, or use `npm run test:healthdamped`.

const assert = require('assert');
const { test } = require('node:test');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..', 'dist', 'app.js');
const RECOVERY_MESSAGE = 'health dampening or drain grace ended: reporting healthy again';
const POLLING_INTERVAL = 1;
const DAMPENING_INTERVAL = 3;
const WAIT_TIMEOUT_MS = 20000;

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

async function startApp(dampeningReportsDrain) {
    let jicofoHealthy = true;
    const fakeSignalNode = http.createServer((req, res) => {
        if (req.url === '/about/health' && !jicofoHealthy) {
            res.writeHead(503);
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
        cwd: tempDir,
        env: {
            PATH: process.env.PATH || '',
            JICOFO_ORIG: origin,
            PROSODY_ORIG: origin,
            STATUS_PATH: statusPath,
            HTTP_PORT: String(httpPort),
            TCP_PORT: String(tcpPort),
            POLLING_INTERVAL: String(POLLING_INTERVAL),
            HEALTH_DAMPENING_INTERVAL: String(DAMPENING_INTERVAL),
            DRAIN_GRACE_INTERVAL: String(DAMPENING_INTERVAL + 1),
            DAMPENING_REPORTS_DRAIN: String(dampeningReportsDrain),
            CONSUL_STATUS: 'false',
            CONSUL_REPORTS: 'false',
            CENSUS_POLL: 'false',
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
    const getReport = async () => JSON.parse((await httpGet(reportUrl)).body);

    return {
        messages,
        getReport,
        healthStatus() {
            return httpGet(healthUrl).then((res) => res.status);
        },
        setJicofoHealthy(healthy) {
            jicofoHealthy = healthy;
        },
        setStatusFile(contents) {
            fs.writeFileSync(statusPath, contents);
        },
        waitForHealthy(expectedStatus) {
            return waitFor(
                async () => (await httpGet(healthUrl)).status === expectedStatus,
                `health status ${expectedStatus}`,
            );
        },
        waitForStarted() {
            return waitFor(
                () =>
                    messages().some((message) =>
                        message.startsWith(`signal-sidecar http listener started on: ${httpPort}`),
                    ),
                'app http listener',
            );
        },
        async stop() {
            child.kill('SIGTERM');
            fakeSignalNode.close();
            fs.rmSync(tempDir, { recursive: true, force: true });
        },
    };
}

test('logs recovery after a hard down leaves dampening', async () => {
    const app = await startApp(true);
    try {
        await app.waitForStarted();

        // A healthy poll must happen first so the unhealthy transition is real.
        await app.waitForHealthy(200);

        // A forced unhealthy status file is a hard down, so it bypasses drain grace.
        app.setStatusFile('unhealthy');
        await waitFor(
            () => app.messages().includes('signal node state changed from healthy to unhealthy'),
            'unhealthy transition log',
        );

        // Recover. The poll says healthy, but the reported health stays damped.
        app.setStatusFile('ready');
        await waitFor(
            () => app.messages().includes('signal node state changed from unhealthy to healthy'),
            'polled healthy transition log',
        );
        await app.waitForHealthy(503);

        const dampedReport = await app.getReport();
        assert.strictEqual(dampedReport.healthdamped, true, 'expected a healthdamped report');
        assert.ok(
            !app.messages().includes(RECOVERY_MESSAGE),
            'the healthy-again message must not be logged while still healthdamped',
        );

        await app.waitForHealthy(200);
        await sleep(100);

        const recoveryLogs = app.messages().filter((message) => message === RECOVERY_MESSAGE);
        assert.strictEqual(recoveryLogs.length, 1, `expected one recovery log line, found ${recoveryLogs.length}`);
    } finally {
        await app.stop();
    }
});

for (const dampeningReportsDrain of [true, false]) {
    test(`logs recovery after a soft down inside the grace period (DAMPENING_REPORTS_DRAIN=${dampeningReportsDrain})`, async () => {
        const app = await startApp(dampeningReportsDrain);
        try {
            await app.waitForStarted();
            await app.waitForHealthy(200);

            // jicofo answers 503 while prosody stays healthy: a soft down. REST
            // stays healthy during the grace period while the agent reports drain.
            app.setJicofoHealthy(false);
            await waitFor(async () => {
                const report = await app.getReport();
                return report.status === 'drain' && report.healthy;
            }, 'drain report during grace period');
            assert.strictEqual(await app.healthStatus(), 200, 'REST stays healthy during the grace period');
            assert.ok(
                !app.messages().includes(RECOVERY_MESSAGE),
                'the healthy-again message must not be logged while still healthdamped',
            );

            // Recover inside the grace period. The agent returns to ready, and
            // leaving healthdamped must be logged exactly once.
            app.setJicofoHealthy(true);
            await waitFor(async () => {
                // Sampling the report is what drives healthReportRightNow.
                await app.getReport();
                return app.messages().includes(RECOVERY_MESSAGE);
            }, 'soft-down recovery log');
            await sleep(1000);

            const recoveryLogs = app.messages().filter((message) => message === RECOVERY_MESSAGE);
            assert.strictEqual(recoveryLogs.length, 1, `expected one recovery log line, found ${recoveryLogs.length}`);
        } finally {
            await app.stop();
        }
    });
}
