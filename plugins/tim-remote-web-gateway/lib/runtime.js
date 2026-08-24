/**
 * The plugin's host runtime: gateway + device sessions + pairing + public
 * origin + Quick Tunnel, owned as one lifecycle.
 *
 * Deliberately independent of cordis: `apply` in index.ts is a thin adapter
 * that wires DSH services (webServer port, connection RPC, logger) into this
 * factory, and the tests drive the factory directly with fakes.
 *
 * Security invariants (carried from R02/R03):
 *   - the gateway and its health port bind LOOPBACK only
 *   - the public origin starts CLOSED and only opens with a validated tunnel
 *     URL; tunnel stop/crash closes it first
 *   - the tunnel targets the loopback GATEWAY, never DSH directly
 *   - every management RPC endpoint sits behind the gateway's denied public
 *     prefix, so the public entry can never reach it
 *   - the device-session state file fails closed on corruption
 *   - every unused pairing ticket dies when the tunnel stops or the URL
 *     changes
 *   - plugin load never auto-opens the network: the tunnel starts OFF and
 *     only the user's explicit "enable" gesture starts it
 */
import { mkdir } from 'node:fs/promises';
import { createPairingAuthenticator } from '../vendor/tim-remote-web-gateway/dist/auth.js';
import { createDeviceSessionStore, } from '../vendor/tim-remote-web-gateway/dist/device-session.js';
import { startGateway } from '../vendor/tim-remote-web-gateway/dist/gateway.js';
import { createPairingService } from '../vendor/tim-remote-web-gateway/dist/pairing.js';
import { createPairingRoutes } from '../vendor/tim-remote-web-gateway/dist/pairing-routes.js';
import { createPublicOriginController } from '../vendor/tim-remote-web-gateway/dist/public-origin.js';
import { createQuickTunnelService } from '../vendor/tim-remote-web-gateway/dist/quick-tunnel.js';
import { hardenWindowsDirectory } from './acl.js';
import { MANAGEMENT_RPC_CHANNEL } from './config.js';
import { createGithubAuthService } from './github.js';
import { pluginDirectories } from './home.js';
import { createNetworkConfigStore } from './network-config.js';
import { createUpdateService } from './updater.js';
import { REMOTE_ERROR_CODE_SET } from './wire.js';
/** The pairing auth slice of the gateway config (kept in one place). */
function pairingAuthConfig(options, dirs) {
    return {
        mode: 'pairing',
        deviceSessionFile: dirs.deviceSessionFile,
        deviceMax: options.config.deviceMax,
        sessionTtlMs: options.config.sessionTtlMs,
        ticketTtlMs: options.config.ticketTtlMs,
        ticketMax: options.config.ticketMax,
        claimRateLimit: options.config.claimRateLimit,
        claimRateWindowMs: options.config.claimRateWindowMs,
    };
}
export async function createRemoteRuntime(options) {
    const dirs = pluginDirectories(options.dshHome);
    await mkdir(dirs.stateDir, { recursive: true });
    await mkdir(dirs.cacheDir, { recursive: true });
    // Protect the plugin's own sensitive state directory (current user + SYSTEM
    // only); the harness home itself is never touched.
    await (options.hardenDir ?? hardenWindowsDirectory)(dirs.root);
    // R06C4: UI-owned download network/source settings. Defaults come from the
    // plugin config (cordis.patch.yml); the UI writes are persisted next to the
    // other plugin state and take effect on the next download.
    const networkConfig = createNetworkConfigStore({
        file: dirs.networkConfigFile,
        defaults: {
            network: options.config.downloadNetwork,
            source: options.config.downloadSource,
            ...(options.config.customProxyUrl === undefined ? {} : { customProxyUrl: options.config.customProxyUrl }),
        },
    });
    // Corrupt state fails closed HERE: the plugin reports startup-failed and
    // nothing serves, instead of silently starting with an empty device set.
    const sessions = await createDeviceSessionStore({
        file: dirs.deviceSessionFile,
        maxDevices: options.config.deviceMax,
        ttlMs: options.config.sessionTtlMs,
        ...(options.now === undefined ? {} : { now: options.now }),
    });
    const pairing = createPairingService({
        ttlMs: options.config.ticketTtlMs,
        maxTickets: options.config.ticketMax,
        claimRateLimit: options.config.claimRateLimit,
        claimRateWindowMs: options.config.claimRateWindowMs,
        ...(options.now === undefined ? {} : { now: options.now }),
    });
    const updater = options.updater ?? createUpdateService({
        pluginRootDir: options.pluginRootDir,
        stateFile: dirs.updateStateFile,
        registryPackage: 'tim-remote-web-gateway',
        githubRepo: 'chenyuqing/mydsh-plugins',
        cliProfile: options.config.cliProfile,
        minCheckIntervalMs: options.config.updateIntervalMs,
        logger: options.logger,
        ...(options.now === undefined ? {} : { now: options.now }),
    });
    const github = options.githubAuth ?? createGithubAuthService({
        clientId: options.config.githubClientId,
        allowedUserIds: options.config.githubAllowedUserIds,
        stateFile: dirs.githubAuthFile,
        logger: options.logger,
        ...(options.now === undefined ? {} : { now: options.now }),
    });
    /** Remote-login adapter: GitHub ONLY mints OUR Device Session, nothing else. */
    const githubRoutes = {
        // Evaluated PER REQUEST: the bound identity loads asynchronously at
        // startup, so a captured boolean would be stuck false (real-device E2E).
        get enabled() { return github.remoteEnabled; },
        start: async () => {
            const result = await github.remoteStart();
            if (typeof result === 'string') {
                return { error: result === 'rate-limited' ? 'rate-limited' : 'unavailable' };
            }
            return result;
        },
        poll: flowId => github.remotePoll(flowId),
        cancel: flowId => github.cancel(flowId),
    };
    const publicOrigin = createPublicOriginController();
    const config = {
        listenHost: '127.0.0.1',
        port: options.config.gatewayPort,
        healthPort: options.config.healthPort,
        upstream: options.upstream,
        // Unused in pairing mode: the injected controller overrides the static
        // provider, so this placeholder is never read.
        publicOrigin: new URL('https://gateway.invalid'),
        auth: pairingAuthConfig(options, dirs),
        deniedPublicPaths: [MANAGEMENT_RPC_CHANNEL],
    };
    const routes = createPairingRoutes({
        pairing,
        sessions,
        sessionTtlMs: options.config.sessionTtlMs,
        logger: options.logger,
        github: githubRoutes,
    });
    const gateway = await startGateway(config, {
        authenticator: createPairingAuthenticator({ sessions }),
        logger: options.logger,
        publicOriginProvider: publicOrigin,
        pairing: { routes, pageFor: routes.pageFor },
    });
    // The tunnel targets the ACTUAL bound gateway port and stays OFF until the
    // user explicitly enables remote access.
    const createdTunnel = createQuickTunnelService({
        cacheDir: dirs.cacheDir,
        gatewayPort: gateway.port,
        startTimeoutMs: options.config.tunnelStartTimeoutMs,
        // Named-tunnel mode: pass the token and fixed hostname through to the
        // transport; when both are set the service runs `tunnel run --token`
        // and reports the configured hostname as the origin.
        ...(options.config.tunnelToken !== undefined && options.config.publicHostname !== undefined ? {
            tunnelToken: options.config.tunnelToken,
            publicHostname: options.config.publicHostname,
        } : {}),
        // R06C4: re-read the persisted download settings for EVERY download, so a
        // UI change (network mode, source mode, custom proxy) applies immediately.
        resolveNetwork: async () => {
            const settings = await networkConfig.get();
            return {
                network: { network: settings.network, ...(settings.customProxyUrl === undefined ? {} : { customProxyUrl: settings.customProxyUrl }) },
                source: settings.source,
            };
        },
        // Downloader local-log diagnostics (route abandonments incl. the AUTO slow
        // gate). Never user-facing; the downloader itself guarantees no credentials
        // or one-time URLs are ever emitted.
        onDiagnostic: (diagnostic) => {
            options.logger.warn({ event: 'cloudflared_download_diagnostic', cause: diagnostic });
        },
        onReady: url => {
            publicOrigin.set(url);
            // A fresh tunnel URL must never inherit tickets minted for an older
            // origin; the client re-issues a ticket when it sees the new URL.
            pairing.invalidateAll();
        },
        onClosed: () => {
            publicOrigin.clear();
            pairing.invalidateAll();
        },
    });
    const tunnel = options.tunnelOverride ?? createdTunnel;
    let disposed = false;
    function status() {
        if (disposed) {
            return { available: true, enabled: false, phase: 'idle', devices: sessions.list() };
        }
        const tunnelStatus = tunnel.status();
        return {
            available: true,
            enabled: tunnelStatus.phase === 'ready',
            phase: tunnelStatus.phase,
            ...(tunnelStatus.publicUrl === undefined ? {} : { publicUrl: tunnelStatus.publicUrl }),
            ...(tunnelStatus.binarySource === undefined ? {} : { binarySource: tunnelStatus.binarySource }),
            ...(tunnelStatus.lastErrorCode === undefined ? {} : { errorCode: tunnelStatus.lastErrorCode }),
            ...(tunnelStatus.startedAt === undefined ? {} : { startedAt: tunnelStatus.startedAt }),
            ...(tunnelStatus.downloadReceivedBytes === undefined ? {} : { downloadReceivedBytes: tunnelStatus.downloadReceivedBytes }),
            ...(tunnelStatus.downloadTotalBytes === undefined ? {} : { downloadTotalBytes: tunnelStatus.downloadTotalBytes }),
            ...(tunnelStatus.downloadPercent === undefined ? {} : { downloadPercent: tunnelStatus.downloadPercent }),
            ...(tunnelStatus.downloadElapsedMs === undefined ? {} : { downloadElapsedMs: tunnelStatus.downloadElapsedMs }),
            ...(tunnelStatus.downloadSpeedBytesPerSecond === undefined ? {} : { downloadSpeedBytesPerSecond: tunnelStatus.downloadSpeedBytesPerSecond }),
            ...(tunnelStatus.downloadProxySource === undefined ? {} : { downloadProxySource: tunnelStatus.downloadProxySource }),
            ...(tunnelStatus.downloadProxyDisplay === undefined ? {} : { downloadProxyDisplay: tunnelStatus.downloadProxyDisplay }),
            ...(tunnelStatus.downloadSource === undefined ? {} : { downloadSource: tunnelStatus.downloadSource }),
            ...(tunnelStatus.downloadSourceChanging === undefined ? {} : { downloadSourceChanging: tunnelStatus.downloadSourceChanging }),
            ...(updater.status().currentVersion === '0.0.0' ? {} : { pluginVersion: updater.status().currentVersion }),
            devices: sessions.list(),
        };
    }
    function issueTicket() {
        if (tunnel.status().phase !== 'ready')
            return 'tunnel-not-ready';
        const ticket = pairing.issue();
        return { secret: ticket.secret, code: ticket.code, expiresAt: ticket.expiresAt };
    }
    return {
        gatewayPort: gateway.port,
        status,
        async tunnelStart() {
            try {
                const url = await tunnel.start();
                // Open the origin on the resolved URL. Idempotent with the created
                // tunnel's own onReady hook (same URL); this also covers an injected
                // test tunnel that has no hook wiring.
                publicOrigin.set(url);
                pairing.invalidateAll();
                // R06C4B first-enable flow (allowed creation action A): exactly ONE
                // initial ticket per tunnel lifecycle, issued HOST-side. A browser
                // mount / status poll / settings remount can never create a ticket —
                // the client only ever reads pairingStatus().
                if (tunnel.status().phase === 'ready')
                    pairing.issue();
                return { ok: true, url: url.origin };
            }
            catch (error) {
                // Map ONLY a stable plugin code; never a raw DOMException numeric
                // `.code` (e.g. AbortError === 20) leaking into the wire. The original
                // cause stays in the local log for diagnostics — never shown raw.
                const candidate = error?.code;
                const code = typeof candidate === 'string' && REMOTE_ERROR_CODE_SET.has(candidate)
                    ? candidate
                    : 'internal';
                options.logger.warn({
                    event: 'tunnel_start_failed',
                    code,
                    cause: error instanceof Error ? error.message : String(error),
                });
                return { ok: false, errorCode: code };
            }
        },
        async tunnelStop() {
            await tunnel.stop();
            // R06C4B: stopping remote control IMMEDIATELY invalidates the active
            // pairing ticket (spec §13). The real tunnel also does this through its
            // onClosed hook; doing it here makes the runtime the owner regardless of
            // the tunnel implementation, so no stale ticket can survive a stop.
            pairing.invalidateAll();
            return { ok: true };
        },
        pairingStatus() {
            const state = pairing.peek();
            switch (state.state) {
                case 'none':
                    return { state: 'none' };
                case 'active': {
                    const { id, secret, code, expiresAt } = state.ticket;
                    return { state: 'active', id, secret, code, expiresAt };
                }
                case 'consumed':
                    return { state: 'consumed', id: state.id, consumedAt: state.consumedAt };
                case 'expired':
                    return { state: 'expired', id: state.id, expiresAt: state.expiresAt };
            }
        },
        pairingRotate() {
            pairing.invalidateAll(); // the user asked for a fresh ticket: old ones die now
            return issueTicket();
        },
        deviceList() {
            return sessions.list();
        },
        async deviceRevoke(deviceId) {
            if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 64) {
                return { ok: false, errorCode: 'bad-request' };
            }
            try {
                const revoked = await sessions.revoke(deviceId); // durable: resolves true only after persist
                return { ok: true, revoked };
            }
            catch {
                return { ok: false, errorCode: 'persist-failed' };
            }
        },
        async deviceRevokeAll() {
            try {
                await sessions.revokeAll(); // durable: resolves only after persist
                return { ok: true };
            }
            catch {
                return { ok: false, errorCode: 'persist-failed' };
            }
        },
        async updateCheck(force) {
            return await updater.check(force);
        },
        async updateApply() {
            return await updater.apply();
        },
        async githubStatus() {
            return await github.status();
        },
        async githubBindStart() {
            const result = await github.bindStart();
            if (typeof result !== 'string')
                return result;
            const map = {
                'disabled': 'github-disabled',
                'rate-limited': 'github-rate-limited',
                'busy': 'github-busy',
                'unavailable': 'github-unavailable',
            };
            return map[result] ?? 'github-unavailable';
        },
        async githubBindPoll(flowId) {
            if (typeof flowId !== 'string' || flowId.length === 0 || flowId.length > 128) {
                return 'bad-request';
            }
            return await github.bindPoll(flowId);
        },
        async githubUnbind() {
            try {
                const okResult = await github.unbind();
                return okResult ? { ok: true } : { ok: false, errorCode: 'persist-failed' };
            }
            catch {
                return { ok: false, errorCode: 'persist-failed' };
            }
        },
        async networkConfigGet() {
            return await networkConfig.get();
        },
        async networkConfigSet(settings) {
            // Same fail-closed rules as the plugin config: unknown modes and
            // credential-bearing custom proxy URLs are rejected (never persisted).
            if (settings.network !== 'auto' && settings.network !== 'direct' && settings.network !== 'custom') {
                return { ok: false, errorCode: 'bad-request' };
            }
            if (settings.source !== 'auto' && settings.source !== 'official' && settings.source !== 'mirror') {
                return { ok: false, errorCode: 'bad-request' };
            }
            const customProxyUrl = settings.customProxyUrl;
            if (customProxyUrl !== undefined && customProxyUrl.trim() !== '') {
                let url;
                try {
                    url = new URL(customProxyUrl.trim());
                }
                catch {
                    return { ok: false, errorCode: 'bad-request' };
                }
                if (url.protocol !== 'http:' && url.protocol !== 'https:')
                    return { ok: false, errorCode: 'bad-request' };
                if (url.username !== '' || url.password !== '')
                    return { ok: false, errorCode: 'bad-request' };
            }
            try {
                const next = {
                    network: settings.network,
                    source: settings.source,
                    ...(customProxyUrl !== undefined && customProxyUrl.trim() !== '' ? { customProxyUrl: customProxyUrl.trim() } : {}),
                };
                await networkConfig.set(next);
                return { ok: true };
            }
            catch {
                return { ok: false, errorCode: 'persist-failed' };
            }
        },
        async dispose() {
            if (disposed)
                return;
            disposed = true;
            // CLOSED first (tunnel.stop clears the origin before killing the
            // process), then the gateway, then every unused ticket.
            await tunnel.stop();
            pairing.invalidateAll();
            await gateway.close();
        },
    };
}
