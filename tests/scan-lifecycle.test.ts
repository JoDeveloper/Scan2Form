import { once } from 'events';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { setTimeout as delay } from 'timers/promises';
import request from 'supertest';
import { bridgeFixture } from './bridge-fixture';

let fixture: ReturnType<typeof bridgeFixture>;
beforeEach(() => { fixture = bridgeFixture(); });
afterEach(() => fixture.close());

function startBody(port: number) {
    const req = http.request({
        hostname: '127.0.0.1', port, path: '/scan', method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': 2 },
    });
    const response = once(req, 'response').then(([res]) => res as http.IncomingMessage);
    req.write('{');
    return { req, response };
}

test.each(['DELIVERY_IDLE_TIMEOUT_MS', 'DELIVERY_TIMEOUT_MS'] as const)(
    'stalled delivery is terminated by %s and releases the file and slot', async limit => {
        fixture.config[limit] = 200;
        fixture.scan.mockImplementationOnce(async (_, file) => {
            // A sparse file larger than the connection's buffers.
            fs.writeFileSync(file, '');
            fs.truncateSync(file, 64 * 1024 * 1024);
        });
        const server = await fixture.start();
        const { port } = server.address() as AddressInfo;
        // Observe the server socket. A paused client may still have unread bytes
        // queued ahead of the close notification.
        const closed = new Promise<boolean>(resolve => {
            server.once('request', (_req, res: http.ServerResponse) => {
                res.once('close', () => resolve(res.writableFinished));
            });
        });
        const stalled = startBody(port);
        stalled.req.end('}');
        const response = await stalled.response;
        response.pause();
        try {
            expect(response.statusCode).toBe(200);
            expect(await closed).toBe(false);
            const app = request(server);
            for (let i = 0; i < 50 && (await app.get('/health')).body.busy; i++) await delay(10);
            expect(fs.readdirSync(fixture.config.TEMP_DIR)).toEqual([]);
            await app.post('/scan').send({}).expect(200);
            expect(fixture.scan).toHaveBeenCalledTimes(2);
        } finally {
            stalled.req.destroy();
        }
    },
);

test('a receiver making progress can finish inside both deadlines', async () => {
    fixture.config.DELIVERY_IDLE_TIMEOUT_MS = 500;
    fixture.config.DELIVERY_TIMEOUT_MS = 3000;
    const size = 4 * 1024 * 1024;
    fixture.scan.mockImplementation(async (_, file) => fs.writeFileSync(file, Buffer.alloc(size)));
    const server = await fixture.start();
    const { req, response } = startBody((server.address() as AddressInfo).port);
    req.end('}');
    let bytes = 0;
    for await (const chunk of await response) {
        bytes += chunk.length;
        await delay(2);
    }
    expect(bytes).toBe(size);
});

test('only one of three pending JSON bodies can acquire and release the scanner', async () => {
    const server = await fixture.start();
    const app = request(server);
    let arrivals = 0;
    const ready = new Promise<void>(resolve => {
        server.on('request', () => { if (++arrivals === 3) resolve(); });
    });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    fixture.scan.mockImplementation(async (_, file) => {
        await gate;
        fs.writeFileSync(file, 'winner');
    });
    const pending = Array.from({ length: 3 }, () => startBody((server.address() as AddressInfo).port));
    try {
        await ready;
        expect(fixture.scan).not.toHaveBeenCalled();
        for (const { req } of pending) req.end('}');
        const responses = pending.map(({ response }) => response.then(res => {
            res.resume();
            return res.statusCode;
        }));
        expect(await Promise.race(responses)).toBe(409);
        await app.post('/scan').send({}).expect(409);
        expect((await app.get('/health')).body.busy).toBe(true);
        finish();
        expect((await Promise.all(responses)).sort()).toEqual([200, 409, 409]);
        expect(fixture.scan).toHaveBeenCalledTimes(1);
        expect(fixture.scan.mock.calls[0][2]?.aborted).toBe(false);
    } finally {
        finish();
        for (const { req } of pending) req.destroy();
    }
});
