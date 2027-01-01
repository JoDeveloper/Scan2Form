import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { createBridgeServer } from '../src/bridge-server';

// Isolate the module's process-wide scanner state and never invoke a real driver.
export function bridgeFixture() {
    jest.resetModules();
    const { CONFIG } = require('../src/config') as typeof import('../src/config');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'scan2form-test-'));
    Object.assign(CONFIG, {
        TEMP_DIR: path.join(temp, 'scans'), HOST: '127.0.0.1', PORT: 3000,
        API_TOKEN: null, TLS_CERT_FILE: '', TLS_KEY_FILE: '', ALLOWED_ORIGINS: [],
    });
    const { Naps2Engine } = require('../src/engines/naps2-engine') as typeof import('../src/engines/naps2-engine');
    const available = jest.spyOn(Naps2Engine.prototype, 'isAvailable').mockResolvedValue(true);
    const list = jest.spyOn(Naps2Engine.prototype, 'listDevices').mockResolvedValue([{ name: 'Office scanner' }]);
    const scan = jest.spyOn(Naps2Engine.prototype, 'scan').mockImplementation(async (_, file) => {
        await fs.promises.writeFile(file, 'scan result', { flag: 'wx' });
    });
    let server: ReturnType<typeof createBridgeServer> | undefined;
    return {
        temp, config: CONFIG, available, list, scan,
        async start() {
            const { createBridgeServer } = require('../src/bridge-server') as typeof import('../src/bridge-server');
            server = createBridgeServer();
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            return server;
        },
        async close() {
            if (server?.listening) {
                server.closeAllConnections?.();
                await new Promise<void>(resolve => server!.close(() => resolve()));
            }
            jest.restoreAllMocks();
            await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 2 });
        },
    };
}
