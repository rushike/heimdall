import path from 'node:path';
import { loadConfig, type LoadConfigOptions, type ProxyConfig } from './config.js';
import { HeimdallDB } from './db/sqlite.js';
import {
  createDefaultRegistry,
  type TokenNormalizerRegistry,
  type TrackedEvent,
} from './parsers/index.js';
import { extractReasoningSummary } from './parsers/turns.js';
import { startProxyServer, type ProxyServerInstance } from './proxy/server.js';
import { startUiServer, type UiServerInstance } from './ui/server.js';

export interface ProxyRuntime {
  config: ProxyConfig;
  db: HeimdallDB;
  registry: TokenNormalizerRegistry;
  proxy: ProxyServerInstance;
  ui: UiServerInstance;
  close: () => Promise<void>;
}

export async function startHeimdall(
  overrides: Partial<ProxyConfig> = {},
  registry: TokenNormalizerRegistry = createDefaultRegistry(),
  configOptions: LoadConfigOptions = {},
): Promise<ProxyRuntime> {
  const config = loadConfig(overrides, configOptions);
  const dbPath = path.join(config.dataDir, 'proxy.db');
  const db = new HeimdallDB(dbPath, false, {
    cdcThresholdBytes: config.cdcThresholdBytes,
    responseCdcThresholdBytes: config.responseCdcThresholdBytes,
  });
  const ui = await startUiServer(config, db);

  let loggedTrackingError = false;
  const proxy = await startProxyServer(config, (exchange) => {
    try {
      const event: TrackedEvent = registry.normalize(exchange);
      const reasoningSummary = extractReasoningSummary(
        event.provider,
        exchange.responseBody,
        Boolean(event.stream),
      );
      const bodies = config.captureBodies
        ? {
            requestBody: exchange.requestBody,
            responseBody: exchange.responseBody,
            requestTruncated: exchange.requestTruncated,
            responseTruncated: exchange.responseTruncated,
            reasoningSummary,
          }
        : reasoningSummary
          ? {
              requestBody: null,
              responseBody: null,
              reasoningSummary,
            }
          : undefined;
      db.insertEvent(event, bodies);
      ui.emitEvent(event);
      if (config.verbose) {
        console.log(
          `[TRACK]  ${event.provider} ${event.model ?? '(unknown)'} status=${event.status_code} in=${event.input_tokens ?? '-'} out=${event.output_tokens ?? '-'}`,
        );
      }
    } catch (err) {
      // Fail-open: never allow tracking/DB errors to interfere with proxied traffic,
      // but always surface the first failure (and every failure in verbose mode).
      if (!loggedTrackingError || config.verbose) {
        loggedTrackingError = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[ERROR]  Failed to record proxied request: ${msg}`);
      }
    }
  });

  return {
    config,
    db,
    registry,
    proxy,
    ui,
    close: async () => {
      await proxy.close();
      await ui.close();
      db.close();
    },
  };
}

export * from './config.js';
export * from './db/sqlite.js';
export * from './parsers/index.js';
export * from './proxy/server.js';
export * from './proxy/connect.js';
export * from './proxy/forward.js';
export * from './proxy/rules.js';
export * from './proxy/upstream.js';
export * from './tls/ca.js';
export * from './ui/server.js';
