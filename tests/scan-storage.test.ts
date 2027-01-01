import fs from 'fs';
import type { FileHandle } from 'fs/promises';
import path from 'path';
import request from 'supertest';
import { bridgeFixture } from './bridge-fixture';

const posix = process.platform === 'win32' ? test.skip : test;
let fixture: ReturnType<typeof bridgeFixture>;
beforeEach(() => { fixture = bridgeFixture(); });
afterEach(() => fixture.close());

posix('rejects shared storage and writable parents without changing their permissions', async () => {
    const { TEMP_DIR } = fixture.config;
    fs.mkdirSync(TEMP_DIR);
    fs.chmodSync(TEMP_DIR, 0o777);
    await expect(fixture.start()).rejects.toThrow('TEMP_DIR');
    fixture.config.TEMP_DIR = path.join(TEMP_DIR, 'nested');
    await expect(fixture.start()).rejects.toThrow('TEMP_DIR');
    expect(fs.statSync(TEMP_DIR).mode & 0o777).toBe(0o777);
    expect(fs.readdirSync(TEMP_DIR)).toEqual([]);
});

posix('refuses symbolic links at the root or in a parent', async () => {
    const link = fixture.config.TEMP_DIR;
    fs.symlinkSync(fixture.temp, link, 'dir');
    await expect(fixture.start()).rejects.toThrow('TEMP_DIR');
    fixture.config.TEMP_DIR = path.join(link, 'nested');
    await expect(fixture.start()).rejects.toThrow('TEMP_DIR');
    expect(fs.existsSync(path.join(fixture.temp, 'nested'))).toBe(false);
});

posix.each(['symlink', 'hard link'])('refuses a scanner output that is a %s', async kind => {
    const target = path.join(fixture.temp, 'private.txt');
    fs.writeFileSync(target, 'unrelated data');
    fs.chmodSync(target, 0o640);
    fixture.scan.mockImplementation(async (_, file) => {
        if (kind === 'symlink') fs.symlinkSync(target, file);
        else fs.linkSync(target, file);
    });
    const res = await request(await fixture.start()).post('/scan').send({}).expect(500);
    expect(res.body.code).toBe('FILE_MISSING');
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    expect(fs.readFileSync(target, 'utf8')).toBe('unrelated data');
});

test('delivers only the validated descriptor even if the pathname is replaced', async () => {
    const storage = require('../src/scan-storage') as typeof import('../src/scan-storage');
    const open = storage.openScan;
    let handle: FileHandle | undefined;
    jest.spyOn(storage, 'openScan').mockImplementation(async name => {
        const checked = await open(name);
        handle = checked.file;
        if (process.platform !== 'win32') {
            expect(fs.statSync(path.dirname(name)).mode & 0o777).toBe(0o700);
            expect(fs.fstatSync(handle.fd).mode & 0o777).toBe(0o600);
        }
        fs.renameSync(name, path.join(fixture.temp, 'original.pdf'));
        fs.writeFileSync(name, 'replacement');
        return checked;
    });
    const read = jest.spyOn(fs, 'createReadStream');
    const res = await request(await fixture.start()).post('/scan').send({}).expect(200);
    expect(res.body.toString()).toBe('scan result');
    expect(handle).toBeDefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect((read.mock.calls[0][1] as { fd: FileHandle }).fd).toBe(handle);
});

test('rejects an oversized result before delivery', async () => {
    fixture.config.MAX_SCAN_BYTES = 3;
    const res = await request(await fixture.start()).post('/scan').send({}).expect(413);
    expect(res.body.code).toBe('FILE_TOO_LARGE');
});

posix('startup removes stale scans while preserving unknown files and symlinks', async () => {
    const root = fixture.config.TEMP_DIR;
    fs.mkdirSync(root, { mode: 0o700 });
    const work = path.join(root, 'scan2form-123-ABCdef');
    fs.mkdirSync(work, { mode: 0o700 });
    const stale = path.join(work, 'scan_1234.pdf');
    fs.writeFileSync(stale, 'old');
    fs.writeFileSync(path.join(work, 'keep'), 'untouched');
    fs.symlinkSync(fixture.temp, path.join(work, 'scan_abcd.png'));
    fs.utimesSync(stale, 1, 1);
    fs.utimesSync(work, 1, 1);
    await fixture.start();
    expect(fs.readdirSync(work).sort()).toEqual(['keep', 'scan_abcd.png']);
});
