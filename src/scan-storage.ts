import fs from 'fs';
import path from 'path';
import { CONFIG } from './config';
import { getErrorMessage, ScanError } from './errors';
import { ensureWindowsPrivateDirectory } from './windows-privacy';

const WORK_DIRECTORY = /^scan2form-\d+-[a-zA-Z0-9]{6}$/;
const SCAN_FILE = /^scan_[a-f0-9-]+\.(pdf|jpg|jpeg|png|tiff)$/i;

function checkPrivateDirectory(directory: string): void {
    const stats = fs.lstatSync(directory);
    if (!stats.isDirectory() || stats.uid !== process.geteuid!() || (stats.mode & 0o777) !== 0o700) {
        throw new Error('TEMP_DIR must be a private directory owned by the bridge user with mode 0700.');
    }
}

function ensurePosixRoot(directory: string): string {
    // macOS exposes its system temporary locations through root-owned aliases.
    if (process.platform === 'darwin' && /^\/(tmp|var)\//.test(directory)) {
        directory = '/private' + directory;
    }

    const uid = process.geteuid!();
    let current = '/';
    for (const part of directory.split('/').filter(Boolean)) {
        current = path.join(current, part);
        if (!fs.existsSync(current)) {
            try {
                fs.mkdirSync(current, { mode: 0o700 });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            }
        }
        // A sticky parent (e.g. /tmp) protects entries owned by this user.
        const stats = fs.lstatSync(current);
        if (!stats.isDirectory() || (stats.uid !== uid && stats.uid !== 0) ||
            ((stats.mode & 0o022) !== 0 && (stats.mode & 0o1000) === 0)) {
            throw new Error('TEMP_DIR must be under trusted directories without symbolic links or shared write access.');
        }
    }
    checkPrivateDirectory(directory);
    return directory;
}

function cleanupStaleFiles(root: string): void {
    const cutoff = Date.now() - CONFIG.TEMP_FILE_MAX_AGE_MS;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const target = path.join(root, entry.name);
        try {
            // Also clean up files left by older versions directly in TEMP_DIR.
            if (entry.isFile() && SCAN_FILE.test(entry.name)) {
                if (fs.lstatSync(target).mtimeMs < cutoff) fs.unlinkSync(target);
            } else if (entry.isDirectory() && WORK_DIRECTORY.test(entry.name)) {
                if (process.platform !== 'win32') checkPrivateDirectory(target);
                if (fs.lstatSync(target).mtimeMs >= cutoff) continue;
                for (const file of fs.readdirSync(target, { withFileTypes: true })) {
                    if (!file.isFile() || !SCAN_FILE.test(file.name)) continue;
                    const name = path.join(target, file.name);
                    if (fs.lstatSync(name).mtimeMs < cutoff) fs.unlinkSync(name);
                }
                if (!fs.readdirSync(target).length) fs.rmdirSync(target);
            }
        } catch (error) {
            console.warn('Unable to clean stale scans:', getErrorMessage(error));
        }
    }
}

export function prepareScanRoot(): string {
    let root = path.resolve(CONFIG.TEMP_DIR);
    if (process.platform === 'win32') ensureWindowsPrivateDirectory(root);
    else {
        if (!fs.constants.O_NOFOLLOW) throw new Error('Scan storage requires no-follow file opens.');
        root = ensurePosixRoot(root);
    }
    cleanupStaleFiles(root);
    return root;
}

export async function createScanDirectory(root: string): Promise<string> {
    // Scanner CLIs need a new pathname. Reserve the entire namespace exclusively
    // for this capture, including the SANE intermediate file.
    const directory = await fs.promises.mkdtemp(path.join(root, `scan2form-${process.pid}-`));
    if (process.platform !== 'win32') checkPrivateDirectory(directory);
    return directory;
}

export async function removeScan(filePath: string): Promise<void> {
    try {
        await fs.promises.unlink(filePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await fs.promises.rmdir(path.dirname(filePath));
}

export async function openScan(filePath: string) {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    // Windows has no O_NOFOLLOW. Its private, ACL-protected directory keeps
    // other users out. Check file identity across open there as well.
    const before = process.platform === 'win32' ? await fs.promises.lstat(filePath, { bigint: true }) : undefined;
    if (before && !before.isFile()) throw new ScanError('FILE_MISSING', 'Invalid scan output.');
    const flags = process.platform === 'win32' ? O_RDONLY : O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
    const file = await fs.promises.open(filePath, flags).catch(() => {
        throw new ScanError('FILE_MISSING', 'Scan finished without a readable output file.');
    });
    try {
        const stats = await file.stat({ bigint: true });
        if (!stats.isFile() || !stats.size || stats.nlink !== 1n ||
            (before && (before.ino !== stats.ino || before.dev !== stats.dev)) ||
            (!before && stats.uid !== BigInt(process.geteuid!()))) {
            throw new ScanError('FILE_MISSING', 'Invalid scan output.');
        }
        if (stats.size > CONFIG.MAX_SCAN_BYTES) {
            throw new ScanError('FILE_TOO_LARGE', 'The scanned file exceeds the configured size limit.', null, 413);
        }
        if (process.platform !== 'win32') {
            await file.chmod(0o600).catch(() => {
                throw new ScanError('FILE_PERMISSION_FAILED', 'Unable to secure the scan output file.');
            });
        }
        return { file, size: Number(stats.size) };
    } catch (error) {
        await file.close();
        throw error;
    }
}
