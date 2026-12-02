import { isIP } from 'node:net';
import { resolve4, resolve6 } from 'node:dns/promises';
import { Hono } from 'hono';
import { createNeahplusBridge, NeahplusRefused } from '../../server/neahplus.js';
import { mountNeahplus } from '../../server/neahplusRoutes.js';

const CLOUDFLARE_IP_ALIAS_DOMAIN = 'sslip.io';

/**
 * Workers fetch cannot target an IP literal. sslip.io provides a public
 * wildcard DNS name whose A record encodes the requested IPv4 address.
 * The URL remains HTTP and keeps its original port/path/query; only its
 * hostname is converted for Cloudflare's outbound Fetch API.
 */
const toCloudflareFetchTarget = (url) => {
  const rawHostname = url.hostname.toLowerCase();
  const hostname = rawHostname.startsWith('[') && rawHostname.endsWith(']')
    ? rawHostname.slice(1, -1)
    : rawHostname;
  const family = isIP(hostname);

  if (family === 0) return { url, expectedAddress: null };
  if (family !== 4) {
    throw new NeahplusRefused('Adresse IP IPv6 directe non prise en charge par la passerelle Cloudflare', 502);
  }

  const alias = `${hostname.split('.').join('-')}.${CLOUDFLARE_IP_ALIAS_DOMAIN}`;
  const fetchUrl = new URL(url.toString());
  fetchUrl.hostname = alias;
  return { url: fetchUrl, expectedAddress: hostname };
};

/**
 * Workers does not implement dns.lookup(). Use its supported DNS-over-HTTPS
 * resolver methods and normalize the answers for createPinnedLookup().
 */
export const createCloudflareResolveHost = ({
  resolve4Impl = resolve4,
  resolve6Impl = resolve6,
} = {}) => async (hostname) => {
  const results = await Promise.allSettled([
    resolve4Impl(hostname),
    resolve6Impl(hostname),
  ]);
  const addresses = [];

  for (const result of results) {
    if (result.status === 'fulfilled') {
      for (const address of result.value) {
        addresses.push({
          address: typeof address === 'string' ? address : address.address,
          family: typeof address === 'string'
            ? (address.includes(':') ? 6 : 4)
            : (address.family || (String(address.address).includes(':') ? 6 : 4)),
        });
      }
    }
  }

  if (addresses.length === 0) {
    const failure = results.find((result) => result.status === 'rejected');
    throw failure?.reason || new Error('Aucune adresse DNS pour la destination NEAHPLUS');
  }

  return addresses;
};

/**
 * Cloudflare's global fetch must use public DNS egress for wildcard DNS
 * aliases that are not part of a zone managed by this account. The
 * global_fetch_strictly_public and allow_custom_ports compatibility flags
 * are configured in wrangler.toml for this Pages project.
 *
 * Every hostname is still resolved and checked before fetch. For IP-literal
 * sources, the sslip.io DNS answer must exactly match the signed IPv4 target;
 * this prevents a mismatched alias answer from redirecting the request.
 */
export const createCloudflareFetchTransport = ({
  fetchImpl = (...args) => fetch(...args),
  blockedHosts = [],
} = {}) => async ({ url, method, headers, body, lookup, timeoutMs }) => {
  const rawOriginalHostname = url.hostname.toLowerCase();
  const originalHostname = rawOriginalHostname.startsWith('[') && rawOriginalHostname.endsWith(']')
    ? rawOriginalHostname.slice(1, -1)
    : rawOriginalHostname;

  if (blockedHosts.some((blocked) => originalHostname === blocked || originalHostname.endsWith(`.${blocked}`))) {
    throw new NeahplusRefused('Destination NEAHPLUS correspondant au domaine du site refusée', 502);
  }

  const { url: fetchUrl, expectedAddress } = toCloudflareFetchTarget(url);
  const hostname = fetchUrl.hostname.toLowerCase();

  const addresses = await new Promise((resolve, reject) => {
    lookup(hostname, { all: true, verbatim: true }, (error, resolved) => {
      if (error) reject(error);
      else if (!Array.isArray(resolved) || resolved.length === 0) {
        reject(new Error('Aucune adresse publique pour la destination NEAHPLUS'));
      } else resolve(resolved);
    });
  });

  if (expectedAddress && addresses.some(({ address }) => address !== expectedAddress)) {
    throw new NeahplusRefused('Résolution DNS de l’alias IP NEAHPLUS incohérente', 502);
  }

  return fetchImpl(fetchUrl.toString(), {
    method,
    headers,
    body: ['GET', 'HEAD'].includes(method) ? undefined : body,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
};

export const createNeahplusCloudflareHandler = ({
  resolveHost,
  fetchImpl,
} = {}) => async (request, env) => {
  const secret = String(env.NEAHPLUS_SIGNING_SECRET || '');
  if (secret.length < 32) {
    return new Response('Secret de signature NEAHPLUS non configuré', {
      status: 503,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const requestHost = new URL(request.url).hostname.toLowerCase();
  const configuredBlockedHosts = String(env.NEAHPLUS_BLOCKED_HOSTS || '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const blockedHosts = [...new Set([requestHost, ...configuredBlockedHosts])];
  const bridge = createNeahplusBridge({
    secret,
    resolveHost: resolveHost || createCloudflareResolveHost(),
    transport: createCloudflareFetchTransport({ fetchImpl, blockedHosts }),
  });

  const app = new Hono();
  mountNeahplus(app, bridge);
  return app.fetch(request, env);
};

export const handleNeahplusCloudflare = createNeahplusCloudflareHandler();
