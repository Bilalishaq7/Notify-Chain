import http from 'http';
import * as StellarSDK from '@stellar/stellar-sdk';
import { eventRegistry } from '../store/event-registry';
import { NotificationAPI } from '../services/notification-api';
import { NotificationType } from '../types/scheduled-notification';
import logger from '../utils/logger';
import { generateRequestId } from '../utils/request-id';
import { RateLimitConfig } from '../types';
import { RateLimiter } from './rate-limiter';
import { tracer } from '../utils/tracing';
import { SpanStatusCode, context, propagation, trace } from '@opentelemetry/api';

export interface EventsServerOptions {
  port: number;
  corsOrigin?: string;
  stellarRpcUrl: string;
  discordWebhookUrl?: string;
  notificationAPI?: NotificationAPI | null;
  rateLimit?: RateLimitConfig;
}

type ServiceStatus = 'ok' | 'error' | 'not_configured';

interface ServiceHealth {
  status: ServiceStatus;
  latencyMs?: number;
  detail?: string;
}

interface HealthResponse {
  status: 'ok' | 'degraded' | 'error';
  timestamp: string;
  services: {
    stellarRpc: ServiceHealth;
    discord: ServiceHealth;
    eventRegistry: { status: ServiceStatus; eventCount: number };
  };
}

const HEALTH_TIMEOUT_MS = 5000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timeoutId: NodeJS.Timeout | undefined;
  
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('Health check timed out')), ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}

export async function checkStellarRpc(rpcUrl: string): Promise<ServiceHealth> {
  return tracer.startActiveSpan('stellar.rpc.check_health', async (span) => {
    const start = Date.now();
    try {
      span.setAttribute('rpc.url', rpcUrl);
      const server = new StellarSDK.rpc.Server(rpcUrl);
      await withTimeout(server.getHealth(), HEALTH_TIMEOUT_MS);
      span.setStatus({ code: SpanStatusCode.OK });
      return { status: 'ok', latencyMs: Date.now() - start } as ServiceHealth;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
      span.recordException(err instanceof Error ? err : new Error(errMsg));
      return {
        status: 'error',
        latencyMs: Date.now() - start,
        detail: errMsg,
      } as ServiceHealth;
    } finally {
      span.end();
    }
  });
}

export async function checkDiscord(webhookUrl: string): Promise<ServiceHealth> {
  return tracer.startActiveSpan('discord.webhook.check_health', async (span) => {
    const start = Date.now();
    try {
      const safeUrl = webhookUrl.split('/Webhooks/')[0] + '/Webhooks/***';
      span.setAttribute('discord.webhook_url', safeUrl);

      const response = await withTimeout(
        fetch(webhookUrl, { method: 'GET' }),
        HEALTH_TIMEOUT_MS
      );
      if (response.ok) {
        span.setStatus({ code: SpanStatusCode.OK });
        return { status: 'ok', latencyMs: Date.now() - start } as ServiceHealth;
      }
      span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${response.status}` });
      return {
        status: 'error',
        latencyMs: Date.now() - start,
        detail: `HTTP ${response.status}`,
      } as ServiceHealth;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
      span.recordException(err instanceof Error ? err : new Error(errMsg));
      return {
        status: 'error',
        latencyMs: Date.now() - start,
        detail: errMsg,
      } as ServiceHealth;
    } finally {
      span.end();
    }
  });
}

async function buildHealthResponse(options: EventsServerOptions): Promise<HealthResponse> {
  const [stellarRpc, discord] = await Promise.all([
    checkStellarRpc(options.stellarRpcUrl),
    options.discordWebhookUrl
      ? checkDiscord(options.discordWebhookUrl)
      : Promise.resolve<ServiceHealth>({ status: 'not_configured' }),
  ]);

  const eventRegistryHealth = {
    status: 'ok' as ServiceStatus,
    eventCount: eventRegistry.count(),
  };

  let overallStatus: HealthResponse['status'];
  if (stellarRpc.status === 'error') {
    overallStatus = 'error';
  } else if (discord.status === 'error') {
    overallStatus = 'degraded';
  } else {
    overallStatus = 'ok';
  }

  return {
    status: overallStatus,
    timestamp: new Date().toISOString(),
    services: {
      stellarRpc,
      discord,
      eventRegistry: eventRegistryHealth,
    },
  };
}

export function createEventsServer(options: EventsServerOptions): http.Server {
  const corsOrigin = options.corsOrigin ?? 'http://localhost:5173';
  const rateLimiter = options.rateLimit ? new RateLimiter(options.rateLimit) : undefined;

  const server = http.createServer((req, res) => {
    const extractedContext = propagation.extract(context.active(), req.headers);

    const requestId = generateRequestId();
    const startTime = Date.now();

    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, Authorization');
    res.setHeader('X-Request-Id', requestId);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const spanName = `http.${req.method?.toLowerCase() ?? 'request'} ${req.url?.split('?')[0] ?? '/'}`;
    const httpSpan = tracer.startSpan(spanName, {
      attributes: {
        'http.method': req.method,
        'http.url': req.url,
        'request.id': requestId,
      }
    }, extractedContext);

    const endSpanWithStatus = (statusCode: number) => {
      httpSpan.setAttribute('http.status_code', statusCode);
      if (statusCode >= 500) {
        httpSpan.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP Status ${statusCode}` });
      } else {
        httpSpan.setStatus({ code: SpanStatusCode.OK });
      }
      httpSpan.end();
    };

    context.with(trace.setSpan(extractedContext, httpSpan), () => {
      const executeRoute = () => {
        if (req.method === 'GET' && req.url === '/health') {
          buildHealthResponse(options).then((health) => {
            const httpStatus = health.status === 'error' ? 503 : 200;
            res.writeHead(httpStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(health));
            endSpanWithStatus(httpStatus);
          }).catch((err) => {
            logger.error('Health check failed unexpectedly', { error: err });
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'error', detail: 'Internal health check failure' }));
            httpSpan.recordException(err instanceof Error ? err : new Error(String(err)));
            endSpanWithStatus(500);
          });
          return;
        }

        if (req.method === 'GET' && req.url?.startsWith('/api/events')) {
          const url = new URL(req.url, 'http://localhost');
          const limitParam = url.searchParams.get('limit');
          const limit = limitParam ? parseInt(limitParam, 10) : undefined;

          logger.info('Handling GET /api/events', {
            requestId,
            limit: limit ?? 'all',
          });

          const events =
            limit !== undefined && !Number.isNaN(limit)
              ? eventRegistry.getEvents(limit)
              : eventRegistry.getEvents();

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              count: eventRegistry.count(),
              events,
            })
          );

          logger.info('GET /api/events complete', {
            requestId,
            returned: events.length,
            durationMs: Date.now() - startTime,
          });
          endSpanWithStatus(200);
          return;
        }

        if (req.method === 'POST' && req.url === '/api/schedule') {
          if (!options.notificationAPI) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Scheduler not enabled' }));
            endSpanWithStatus(503);
            return;
          }

          let body = '';
          req.on('data', (chunk) => {
            body += chunk.toString();
          });

          req.on('end', () => {
            tracer.startActiveSpan('db.schedule_notification_tx', async (dbSpan) => {
              try {
                const data = JSON.parse(body);
                
                if (!data.executeAt || !data.payload || !data.targetRecipient) {
                  res.writeHead(400, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: 'Missing required fields: executeAt, payload, targetRecipient' }));
                  dbSpan.setStatus({ code: SpanStatusCode.ERROR, message: 'Missing fields' });
                  endSpanWithStatus(400);
                  return;
                }

                dbSpan.setAttribute('notification.type', data.notificationType || 'DISCORD');
                dbSpan.setAttribute('notification.target', data.targetRecipient);

                const notificationId = await options.notificationAPI!.scheduleNotification({
                  payload: data.payload,
                  notificationType: data.notificationType || NotificationType.DISCORD,
                  targetRecipient: data.targetRecipient,
                  executeAt: new Date(data.executeAt),
                  maxRetries: data.maxRetries,
                  priority: data.priority,
                  eventId: data.eventId,
                  contractAddress: data.contractAddress,
                  metadata: data.metadata,
                });

                res.writeHead(201, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ id: notificationId }));

                logger.info('Notification scheduled via API', {
                  requestId,
                  notificationId,
                  executeAt: data.executeAt,
                });
                dbSpan.setStatus({ code: SpanStatusCode.OK });
                endSpanWithStatus(201);
              } catch (error) {
                logger.error('Failed to schedule notification', { error, requestId });
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: (error as Error).message }));
                dbSpan.recordException(error as Error);
                dbSpan.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
                endSpanWithStatus(500);
              } finally {
                dbSpan.end();
              }
            });
          });
          return;
        }

        if (req.method === 'GET' && req.url === '/api/schedule/stats') {
          if (!options.notificationAPI) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Scheduler not enabled' }));
            endSpanWithStatus(503);
            return;
          }

          options.notificationAPI.getStatistics()
            .then((stats) => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(stats));
              endSpanWithStatus(200);
            })
            .catch((error) => {
              logger.error('Failed to get scheduler stats', { error, requestId });
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: (error as Error).message }));
              httpSpan.recordException(error);
              endSpanWithStatus(500);
            });
          return;
        }

        if (req.method === 'GET' && req.url?.startsWith('/api/schedule/')) {
          if (!options.notificationAPI) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Scheduler not enabled' }));
            endSpanWithStatus(503);
            return;
          }

          const id = parseInt(req.url.split('/').pop() || '', 10);
          if (isNaN(id)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid notification ID' }));
            endSpanWithStatus(400);
            return;
          }

          options.notificationAPI.getNotification(id)
            .then((notification) => {
              if (!notification) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Notification not found' }));
                endSpanWithStatus(404);
                return;
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(notification));
              endSpanWithStatus(200);
            })
            .catch((error) => {
              logger.error('Failed to get notification', { error, requestId, id });
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: (error as Error).message }));
              httpSpan.recordException(error);
              endSpanWithStatus(500);
            });
          return;
        }

        logger.warn('Unhandled request', {
          requestId,
          method: req.method,
          url: req.url,
        });

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        endSpanWithStatus(404);
      };

      if (rateLimiter && req.url?.startsWith('/api/')) {
        rateLimiter.handle(req, res, requestId)
          .then((allowed) => {
            if (allowed) {
              executeRoute();
            } else {
              endSpanWithStatus(429);
            }
          })
          .catch((err) => {
            logger.error('Rate limiter execution error', { error: err, requestId });
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Internal server error' }));
            httpSpan.recordException(err instanceof Error ? err : new Error(String(err)));
            endSpanWithStatus(500);
          });
      } else {
        executeRoute();
      }
    });
  });

  if (rateLimiter) {
    const originalClose = server.close.bind(server);
    server.close = (callback?: (err?: Error) => void) => {
      rateLimiter.destroy();
      return originalClose(callback);
    };
  }

  return server;
}

export function startEventsServer(options: EventsServerOptions): http.Server {
  const server = createEventsServer(options);
  server.listen(options.port, () => {
    logger.info('Events API server listening', { port: options.port });
  });
  return server;
}
