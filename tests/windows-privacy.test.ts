import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { ensureWindowsPrivateDirectory } from '../src/windows-privacy';

jest.mock('child_process', () => ({ spawnSync: jest.fn() }));
const run = jest.mocked(spawnSync);
const resultDefaults = { pid: 0, output: [], signal: null, stdout: '', stderr: '' };

test('passes TEMP_DIR as literal data to the system ACL check', () => {
    const directory = path.resolve('scan & storage');
    run.mockReturnValue({ ...resultDefaults, status: 0, stdout: 'OK\r\n' });
    ensureWindowsPrivateDirectory(directory);
    const [executable, args = [], options] = run.mock.calls[0];
    expect(path.win32.isAbsolute(executable)).toBe(true);
    expect(args).toContain('-NonInteractive');
    expect(args.join(' ')).not.toContain(directory);
    expect(options).toMatchObject({ shell: false, env: { SCAN2FORM_TEMP_DIRECTORY: directory } });
});

test.each([
    { status: 1, stderr: 'Access denied' },
    { status: null, error: new Error('PowerShell unavailable') },
    { status: 0, stdout: '' },
])('fails closed on missing verification (%j)', result => {
    run.mockReturnValue({ ...resultDefaults, ...result });
    expect(() => ensureWindowsPrivateDirectory(path.resolve('scans'))).toThrow('Unable to secure Windows TEMP_DIR');
});

const windows = process.platform === 'win32' ? test : test.skip;
windows('creates a protected directory, verifies inheritance and rejects an inherited root', () => {
    run.mockImplementation(jest.requireActual<typeof import('child_process')>('child_process').spawnSync);
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'scan2form-windows-'));
    const root = path.join(parent, 'private');
    try {
        ensureWindowsPrivateDirectory(root);
        ensureWindowsPrivateDirectory(root);
        const inherited = path.join(root, 'child');
        fs.mkdirSync(inherited);
        expect(() => ensureWindowsPrivateDirectory(inherited)).toThrow('Unable to secure Windows TEMP_DIR');
    } finally {
        fs.rmSync(parent, { recursive: true, force: true });
    }
}, 30000);
