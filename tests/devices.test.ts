import request from 'supertest';
import { bridgeFixture } from './bridge-fixture';

const refresh = '/devices?refresh=1';
const host = '127.0.0.1:3000';
const origin = `http://${host}`;
let fixture: ReturnType<typeof bridgeFixture>;
beforeEach(() => { fixture = bridgeFixture(); });
afterEach(() => fixture.close());

test('rejects untrusted discovery before checking scanner availability', async () => {
    const app = request(await fixture.start());
    await app.get('/devices').expect(403);
    await app.head(refresh).expect(403);
    await app.get(refresh).set('Sec-Fetch-Site', 'cross-site').set('Host', host).expect(403);
    await app.get(refresh).set('Sec-Fetch-Site', 'same-origin').set('Host', 'other.test').expect(403);
    await app.get(refresh).set('Origin', 'https://other.test').expect(403);
    expect(fixture.available).not.toHaveBeenCalled();
});

test('same-origin browser GET and explicitly allowlisted callers can refresh', async () => {
    const allowed = 'https://app.example.test';
    fixture.config.ALLOWED_ORIGINS = [allowed];
    const app = request(await fixture.start());
    await app.get(refresh).set('Sec-Fetch-Site', 'same-origin').set('Host', host).expect(200);
    await app.get(refresh).set('Origin', allowed).set('Sec-Fetch-Site', 'cross-site')
        .expect('Access-Control-Allow-Origin', allowed).expect(200);
    expect(fixture.list).toHaveBeenCalledTimes(2);
});

test('a configured token is mandatory and permits originless discovery', async () => {
    fixture.config.API_TOKEN = 'device-test-token';
    const app = request(await fixture.start());
    await app.get(refresh).set('Origin', origin).expect(401);
    await app.get(refresh).set('Authorization', 'Bearer wrong').expect(401);
    await app.get(refresh).set('Authorization', 'Bearer device-test-token').expect(200);
    expect(fixture.list).toHaveBeenCalledTimes(1);
});

test.each([true, false])('overlapping discovery calls share work (success = %s) and can retry', async success => {
    const server = await fixture.start();
    const app = request(server);
    let received = 0;
    const allStarted = new Promise<void>(resolve => {
        server.on('request', () => {
            if (++received === 8) setImmediate(resolve);
        });
    });
    fixture.list.mockImplementation(async () => {
        await allStarted;
        if (!success) throw new Error('discovery failed');
        return [{ name: 'Office scanner' }];
    });
    const get = () => app.get(refresh).set('Origin', origin);
    const responses = await Promise.all(Array.from({ length: 8 }, get));
    expect(responses.map(r => r.status)).toEqual(Array(8).fill(success ? 200 : 500));
    expect(fixture.list).toHaveBeenCalledTimes(1);

    fixture.list.mockResolvedValue([]);
    await get().expect(200);
    expect(fixture.list).toHaveBeenCalledTimes(2);
});

test.each(['MAX_DEVICE_REQUESTS_PER_WINDOW', 'MAX_GLOBAL_DEVICE_REQUESTS_PER_WINDOW'] as const)(
    'enforces %s for normal lists and refreshes', async limit => {
        fixture.config[limit] = 1;
        const app = request(await fixture.start());
        await app.get('/devices').set('Origin', origin).expect(200);
        const response = await app.get(refresh).set('Origin', origin).expect(429);
        expect(response.body.code).toBe('RATE_LIMITED');
        expect(Number(response.headers['retry-after'])).toBeGreaterThanOrEqual(1);
        expect(fixture.list).toHaveBeenCalledTimes(1);
    },
);
