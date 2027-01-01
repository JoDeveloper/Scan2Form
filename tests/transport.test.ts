import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import { execFileSync } from 'child_process';
import request from 'supertest';
import { bridgeFixture } from './bridge-fixture';

let fixture: ReturnType<typeof bridgeFixture>;
beforeEach(() => { fixture = bridgeFixture(); });
afterEach(() => fixture.close());

test('loopback defaults to HTTP', async () => {
    expect(await fixture.start()).toBeInstanceOf(http.Server);
});

test.each(['0.0.0.0', '::', '192.0.2.1', 'localhost.example.test'])('requires TLS and a token on %s', async host => {
    fixture.config.HOST = host;
    await expect(fixture.start()).rejects.toThrow('SCAN2FORM_API_TOKEN');
    fixture.config.API_TOKEN = 'test-token';
    await expect(fixture.start()).rejects.toThrow('TLS certificate and key');
});

test('never falls back to HTTP for incomplete or invalid certificates', async () => {
    const file = path.join(fixture.temp, 'invalid.pem');
    fixture.config.TLS_CERT_FILE = file;
    await expect(fixture.start()).rejects.toThrow('configured together');
    fs.writeFileSync(file, 'invalid');
    fixture.config.TLS_KEY_FILE = file;
    await expect(fixture.start()).rejects.toThrow();
});

test('serves authenticated scans directly over verified HTTPS', async () => {
    const key = path.join(fixture.temp, 'key.pem');
    const cert = path.join(fixture.temp, 'cert.pem');
    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
        '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    ], { stdio: 'ignore' });

    Object.assign(fixture.config, {
        HOST: '0.0.0.0', API_TOKEN: 'test-token', TLS_KEY_FILE: key, TLS_CERT_FILE: cert,
    });
    const server = await fixture.start();
    expect(server).toBeInstanceOf(https.Server);
    const post = () => request(server).post('/scan').ca(fs.readFileSync(cert)).redirects(0);
    await post().set('Origin', 'https://untrusted.test').set('Authorization', 'Bearer test-token').send({}).expect(403);
    await post().send({}).expect(401);
    expect(fixture.scan).not.toHaveBeenCalled();
    const response = await post().set('Authorization', 'Bearer test-token')
        .set('Origin', 'https://127.0.0.1:3000').send({}).expect(200);
    expect(response.headers.location).toBeUndefined();
    expect(response.headers['content-type']).toBe('application/pdf');
    expect(response.body.toString()).toBe('scan result');
});
