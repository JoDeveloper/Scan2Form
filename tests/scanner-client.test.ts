import { Scan2Form } from '../src/scanner-client';

describe('Scanner client', () => {
    test('sends quality settings and returns a typed file', async () => {
        const body = JSON.stringify({ format: 'png', deviceId: 'scanner-1', dpi: 600, mode: 'gray' });
        const response = {
            ok: true,
            headers: { get: (name: string) => name.toLowerCase() === 'content-type' ? 'image/png' : null },
            blob: async () => new Blob(['scan'], { type: 'image/png' }),
        } as unknown as Response;
        const fetchMock = jest.fn(async (_url: string, init: RequestInit) => {
            expect(init.method).toBe('POST');
            expect(init.credentials).toBe('omit');
            expect(init.redirect).toBe('error');
            expect(init.cache).toBe('no-store');
            expect(init.redirect).toBe('error');
            expect(JSON.parse(String(init.body))).toEqual(JSON.parse(body));
            return response;
        });

        const scanner = new Scan2Form({ fetch: fetchMock as unknown as typeof fetch });
        const result = await scanner.scan({ format: 'png', deviceId: 'scanner-1', dpi: 600, mode: 'gray' });

        expect(result.success).toBe(true);
        expect(result.file?.type).toBe('image/png');
        expect(result.file?.name).toMatch(/\.png$/);
    });

    test('normalizes detailed devices and keeps the legacy names API', async () => {
        const response = {
            ok: true,
            json: async () => ({ devices: [{ id: 'sane:usb-1', name: 'Office scanner', driver: 'sane' }, 'Office scanner'] }),
        } as unknown as Response;
        const fetchMock = jest.fn(async () => response);
        const scanner = new Scan2Form({ fetch: fetchMock as unknown as typeof fetch });

        const detailed = await scanner.listDevices();
        const names = await scanner.getDevices();

        expect(detailed.devices).toEqual([{ id: 'sane:usb-1', name: 'Office scanner', driver: 'sane' }]);
        expect(names.devices).toEqual(['Office scanner']);
    });

    test('rejects non-http bridge URLs', () => {
        expect(() => new Scan2Form('javascript:alert(1)')).toThrow('Bridge URL must use http or https');
    });

    test('rejects non-loopback HTTP bridge URLs', () => {
        expect(() => new Scan2Form('http://192.168.1.20:3000')).toThrow('Non-loopback bridge URLs must use HTTPS');
        expect(() => new Scan2Form({
            bridgeUrl: 'http://192.168.1.20:3000',
            token: 'bridge-token',
        })).toThrow('Non-loopback bridge URLs must use HTTPS');
    });

    test.each(['127.0.0.1', 'localhost', '[::1]'])('keeps the loopback exception for %s', host => {
        expect(() => new Scan2Form({ bridgeUrl: `http://${host}:3000`, token: 'test' })).not.toThrow();
    });

    test('rejects lookalike loopback hostnames', () => {
        expect(() => new Scan2Form('http://localhost.example.test')).toThrow('HTTPS');
        expect(() => new Scan2Form('http://127.0.0.1@other.test')).toThrow('HTTPS');
    });

    test('sends the bearer token directly to HTTPS and forbids redirects', async () => {
        const fetchMock = jest.fn(async (_url: string, _init: RequestInit) => ({
            ok: true, json: async () => ({ status: 'ok' }),
        }));
        const client = new Scan2Form({
            bridgeUrl: 'https://scanner.example.test',
            token: 'test-token',
            fetch: fetchMock as unknown as typeof fetch,
        });
        expect((await client.getHealth()).success).toBe(true);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://scanner.example.test/health');
        expect(init.redirect).toBe('error');
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer test-token');
    });
});
