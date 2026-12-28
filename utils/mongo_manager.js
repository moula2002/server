const mongoose = require('mongoose');

const CENTRAL_DB_NAME = 'zudo-central';

const READY_STATE_LABELS = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
  99: 'uninitialized'
};

const parsePositiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/**
 * Compute a safe MongoDB Atlas connection pool configuration per Node.js worker.
 * Accounts for worker count and leaves headroom for rolling deploys, admin tools, and scripts.
 */
const getPoolConfig = () => {
  const atlasBudget = parsePositiveInt(process.env.MONGO_ATLAS_CONNECTION_BUDGET, 500);
  const workerCount = parsePositiveInt(
    process.env.MONGO_WORKER_COUNT || process.env.WEB_CONCURRENCY || process.env.WORKERS,
    1
  );
  const reserve = Math.min(100, Math.floor(atlasBudget * 0.2));
  const usableBudget = Math.max(10, atlasBudget - reserve);
  const perWorkerCap = Math.max(5, Math.floor(usableBudget / workerCount));
  const defaultMaxPoolSize = Math.min(25, perWorkerCap);
  const maxPoolSize = Math.min(
    perWorkerCap,
    parsePositiveInt(process.env.MONGO_MAX_POOL_SIZE, defaultMaxPoolSize)
  );
  const minPoolSize = Math.min(
    maxPoolSize,
    parsePositiveInt(process.env.MONGO_MIN_POOL_SIZE, 2)
  );

  return {
    atlasBudget,
    workerCount,
    reserve,
    usableBudget,
    maxPoolSize,
    minPoolSize,
    maxIdleTimeMS: parsePositiveInt(process.env.MONGO_MAX_IDLE_TIME_MS, 60000),
    serverSelectionTimeoutMS: parsePositiveInt(process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS, 10000),
    socketTimeoutMS: parsePositiveInt(process.env.MONGO_SOCKET_TIMEOUT_MS, 45000),
    connectTimeoutMS: parsePositiveInt(process.env.MONGO_CONNECT_TIMEOUT_MS, 10000),
    heartbeatFrequencyMS: parsePositiveInt(process.env.MONGO_HEARTBEAT_FREQUENCY_MS, 10000)
  };
};

let primaryConnectPromise = null;
let shutdownPromise = null;
let primaryListenersAttached = false;
let clientSetterHooked = false;
let activeClient = null;
const monitoredClients = new WeakSet();
const serverPools = new Map();

const managedDbConnections = new Map();
const inFlightDbPromises = new Map();

const metrics = {
  connectedCount: 0,
  disconnectedCount: 0,
  reconnectedCount: 0,
  errorCount: 0,
  lastConnectedAt: null,
  lastDisconnectedAt: null,
  lastError: null,
  cmap: {
    poolCreatedCount: 0,
    poolClosedCount: 0,
    activePoolCount: 0,
    connectionsCreated: 0,
    connectionsClosed: 0,
    activeConnections: 0,
    activeCheckedOut: 0,
    totalCheckouts: 0,
    checkoutFailures: 0
  }
};

const getServerAddress = (event) => (event?.address ? String(event.address) : 'default');

const getOrCreateServerPool = (address) => {
  let pool = serverPools.get(address);
  if (!pool) {
    pool = {
      isOpen: false,
      activeConnections: 0,
      activeCheckedOut: 0,
      connectionIds: new Set(),
      checkedOutIds: new Set()
    };
    serverPools.set(address, pool);
  }
  return pool;
};

const recomputeCmapTotals = () => {
  let activePoolCount = 0;
  let activeConnections = 0;
  let activeCheckedOut = 0;

  for (const pool of serverPools.values()) {
    if (pool.isOpen) activePoolCount += 1;
    activeConnections += pool.activeConnections;
    activeCheckedOut += pool.activeCheckedOut;
  }

  metrics.cmap.activePoolCount = activePoolCount;
  metrics.cmap.activeConnections = activeConnections;
  metrics.cmap.activeCheckedOut = activeCheckedOut;
};

const resetActiveCmapPools = () => {
  serverPools.clear();
  metrics.cmap.activePoolCount = 0;
  metrics.cmap.activeConnections = 0;
  metrics.cmap.activeCheckedOut = 0;
};

const attachClientListeners = (client) => {
  if (!client || typeof client.on !== 'function') {
    return;
  }

  if (activeClient !== client) {
    activeClient = client;
    resetActiveCmapPools();
  }

  if (monitoredClients.has(client)) {
    return;
  }
  monitoredClients.add(client);

  client.on('connectionPoolCreated', (event) => {
    if (client !== activeClient) return;
    const pool = getOrCreateServerPool(getServerAddress(event));
    if (pool.isOpen) return;
    pool.isOpen = true;
    metrics.cmap.poolCreatedCount += 1;
    recomputeCmapTotals();
  });

  client.on('connectionPoolClosed', (event) => {
    if (client !== activeClient) return;
    const pool = serverPools.get(getServerAddress(event));
    if (!pool || !pool.isOpen) return;
    pool.isOpen = false;
    pool.activeConnections = 0;
    pool.activeCheckedOut = 0;
    pool.connectionIds.clear();
    pool.checkedOutIds.clear();
    metrics.cmap.poolClosedCount += 1;
    recomputeCmapTotals();
  });

  client.on('connectionCreated', (event) => {
    if (client !== activeClient) return;
    const pool = getOrCreateServerPool(getServerAddress(event));
    const connId = event?.connectionId;
    if (connId !== undefined && connId !== null) {
      if (pool.connectionIds.has(connId)) return;
      pool.connectionIds.add(connId);
    }
    pool.activeConnections += 1;
    metrics.cmap.connectionsCreated += 1;
    recomputeCmapTotals();
  });

  client.on('connectionClosed', (event) => {
    if (client !== activeClient) return;
    const pool = serverPools.get(getServerAddress(event));
    if (!pool) return;
    const connId = event?.connectionId;
    if (connId !== undefined && connId !== null) {
      if (!pool.connectionIds.has(connId)) return;
      pool.connectionIds.delete(connId);
      if (pool.checkedOutIds.delete(connId)) {
        pool.activeCheckedOut = Math.max(0, pool.activeCheckedOut - 1);
      }
    } else if (pool.activeConnections <= 0) {
      return;
    }
    pool.activeConnections = Math.max(0, pool.activeConnections - 1);
    metrics.cmap.connectionsClosed += 1;
    recomputeCmapTotals();
  });

  client.on('connectionCheckedOut', (event) => {
    if (client !== activeClient) return;
    const pool = getOrCreateServerPool(getServerAddress(event));
    const connId = event?.connectionId;
    if (connId !== undefined && connId !== null) {
      if (pool.checkedOutIds.has(connId)) return;
      pool.checkedOutIds.add(connId);
    }
    pool.activeCheckedOut += 1;
    metrics.cmap.totalCheckouts += 1;
    recomputeCmapTotals();
  });

  client.on('connectionCheckedIn', (event) => {
    if (client !== activeClient) return;
    const pool = serverPools.get(getServerAddress(event));
    if (!pool) return;
    const connId = event?.connectionId;
    if (connId !== undefined && connId !== null) {
      if (!pool.checkedOutIds.has(connId)) return;
      pool.checkedOutIds.delete(connId);
    } else if (pool.activeCheckedOut <= 0) {
      return;
    }
    pool.activeCheckedOut = Math.max(0, pool.activeCheckedOut - 1);
    recomputeCmapTotals();
  });

  client.on('connectionCheckOutFailed', () => {
    if (client !== activeClient) return;
    metrics.cmap.checkoutFailures += 1;
  });
};

const hookClientAssignment = (conn) => {
  if (clientSetterHooked || !conn || typeof conn !== 'object') {
    return;
  }
  clientSetterHooked = true;

  let currentClient = conn.client;
  if (currentClient) {
    attachClientListeners(currentClient);
  }

  const ownDesc = Object.getOwnPropertyDescriptor(conn, 'client');
  if (!ownDesc || ownDesc.configurable) {
    Object.defineProperty(conn, 'client', {
      configurable: true,
      enumerable: true,
      get() {
        return currentClient;
      },
      set(nextClient) {
        currentClient = nextClient;
        if (nextClient) {
          attachClientListeners(nextClient);
        }
      }
    });
  }
};

const attachPrimaryListeners = (conn) => {
  if (!conn || typeof conn.on !== 'function') {
    return;
  }
  hookClientAssignment(conn);

  if (primaryListenersAttached) {
    return;
  }
  primaryListenersAttached = true;

  conn.on('connected', () => {
    metrics.connectedCount += 1;
    metrics.lastConnectedAt = new Date().toISOString();
    try {
      const client = typeof conn.getClient === 'function' ? conn.getClient() : conn.client;
      attachClientListeners(client);
    } catch (_) {
      // ignore if client not ready yet
    }
  });

  conn.on('reconnected', () => {
    metrics.reconnectedCount += 1;
    metrics.lastConnectedAt = new Date().toISOString();
    console.log('[MongoManager] Primary connection reconnected');
  });

  conn.on('disconnected', () => {
    metrics.disconnectedCount += 1;
    metrics.lastDisconnectedAt = new Date().toISOString();
    console.warn('[MongoManager] Primary connection disconnected');
  });

  conn.on('close', () => {
    managedDbConnections.clear();
    resetActiveCmapPools();
    activeClient = null;
  });

  conn.on('error', (err) => {
    metrics.errorCount += 1;
    metrics.lastError = {
      message: err?.message || 'Unknown MongoDB error',
      at: new Date().toISOString()
    };
    console.error('[MongoManager] Primary connection error:', err?.message || err);
  });
};

/**
 * Connect (or reuse) the single shared Mongoose primary connection and underlying MongoClient pool.
 * Uses an in-flight promise so concurrent callers share a single connection attempt.
 * @param {string} [uriOverride]
 * @returns {Promise<mongoose.Connection>}
 */
const connectPrimary = async (uriOverride = null) => {
  if (shutdownPromise) {
    throw new Error('MongoDB connection manager is shutting down');
  }

  const baseConn = mongoose.connection;
  attachPrimaryListeners(baseConn);

  if (baseConn.readyState === 1) {
    try {
      const client = typeof baseConn.getClient === 'function' ? baseConn.getClient() : baseConn.client;
      attachClientListeners(client);
    } catch (_) {}
    return baseConn;
  }

  if (primaryConnectPromise) {
    return primaryConnectPromise;
  }

  const uri = uriOverride || process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI environment variable is not configured');
  }

  const poolCfg = getPoolConfig();
  const connectOptions = {
    maxPoolSize: poolCfg.maxPoolSize,
    minPoolSize: poolCfg.minPoolSize,
    maxIdleTimeMS: poolCfg.maxIdleTimeMS,
    serverSelectionTimeoutMS: poolCfg.serverSelectionTimeoutMS,
    socketTimeoutMS: poolCfg.socketTimeoutMS,
    connectTimeoutMS: poolCfg.connectTimeoutMS,
    heartbeatFrequencyMS: poolCfg.heartbeatFrequencyMS
  };

  primaryConnectPromise = (async () => {
    if (baseConn.readyState === 2) {
      await baseConn.asPromise();
    } else {
      await mongoose.connect(uri, connectOptions);
    }

    try {
      const client = typeof baseConn.getClient === 'function' ? baseConn.getClient() : baseConn.client;
      attachClientListeners(client);
    } catch (_) {}

    if (baseConn.name) {
      managedDbConnections.set(baseConn.name, baseConn);
    }

    console.log(
      `[MongoManager] Connected shared pool (db=${baseConn.name || 'default'}, maxPoolSize=${poolCfg.maxPoolSize}, minPoolSize=${poolCfg.minPoolSize}, workers=${poolCfg.workerCount}, atlasBudget=${poolCfg.atlasBudget})`
    );
    return baseConn;
  })();

  try {
    return await primaryConnectPromise;
  } finally {
    primaryConnectPromise = null;
  }
};

/**
 * Get a Mongoose connection for a specific database on the shared cluster pool
 * using `useDb(dbName, { useCache: true })` and an in-flight promise cache.
 * @param {string} dbName
 * @returns {Promise<mongoose.Connection>}
 */
const getDatabaseConnection = async (dbName) => {
  const normalizedName = String(dbName || '').trim();
  const baseConn = await connectPrimary();

  if (!normalizedName || normalizedName === baseConn.name) {
    if (baseConn.name) {
      managedDbConnections.set(baseConn.name, baseConn);
    }
    return baseConn;
  }

  const existing = managedDbConnections.get(normalizedName);
  if (existing && existing.readyState === 1) {
    return existing;
  }

  if (inFlightDbPromises.has(normalizedName)) {
    return inFlightDbPromises.get(normalizedName);
  }

  const initPromise = (async () => {
    // If a stale disconnected handle remains in relatedDbs after a disconnect/reconnect cycle, clear it first
    const staleRelated = baseConn.relatedDbs && baseConn.relatedDbs[normalizedName];
    if (staleRelated && staleRelated.readyState !== 1) {
      try {
        if (typeof baseConn.removeDb === 'function') {
          await baseConn.removeDb(normalizedName);
        } else {
          delete baseConn.relatedDbs[normalizedName];
        }
      } catch (_) {
        if (baseConn.relatedDbs) delete baseConn.relatedDbs[normalizedName];
      }
      managedDbConnections.delete(normalizedName);
    }

    const dbConn = baseConn.useDb(normalizedName, { useCache: true });
    if (dbConn.readyState !== 1 && typeof dbConn.asPromise === 'function') {
      await dbConn.asPromise();
    }

    managedDbConnections.set(normalizedName, dbConn);
    return dbConn;
  })();

  inFlightDbPromises.set(normalizedName, initPromise);
  try {
    return await initPromise;
  } finally {
    inFlightDbPromises.delete(normalizedName);
  }
};

/**
 * Get the shared central database (`zudo-central`) connection on the shared pool.
 * @returns {Promise<mongoose.Connection>}
 */
const getCentralConn = async () => getDatabaseConnection(CENTRAL_DB_NAME);

/**
 * Return a plain object map of cached live database connections (excluding closed ones).
 * Preserves compatibility with callers iterating Object.entries(getTenantConnections()).
 * @returns {Record<string, mongoose.Connection>}
 */
const getManagedConnections = () => {
  const result = {};
  const baseConn = mongoose.connection;

  for (const [name, conn] of managedDbConnections.entries()) {
    if (conn && conn.readyState === 1) {
      result[name] = conn;
    }
  }

  if (baseConn && baseConn.relatedDbs) {
    for (const [name, conn] of Object.entries(baseConn.relatedDbs)) {
      if (conn && conn.readyState === 1 && !result[name]) {
        result[name] = conn;
        managedDbConnections.set(name, conn);
      }
    }
  }

  return result;
};

/**
 * Run an operation with a temporary standalone connection/client and guarantee cleanup on both success and error.
 * @param {Function} factory - Async function returning a closable connection/client
 * @param {Function} work - Async callback receiving the resource
 */
const withTemporaryConnection = async (factory, work) => {
  let conn = null;
  try {
    conn = await factory();
    return await work(conn);
  } finally {
    if (conn && typeof conn.close === 'function') {
      await conn.close().catch(() => {});
    }
  }
};

/**
 * Return centralized connection and pool monitoring metrics (without credentials).
 */
const getConnectionStats = () => {
  const baseConn = mongoose.connection;
  const readyState = baseConn ? baseConn.readyState : 0;
  const activeDbs = [];

  if (baseConn && baseConn.name) {
    activeDbs.push({
      name: baseConn.name,
      readyState,
      state: READY_STATE_LABELS[readyState] || 'unknown',
      isPrimary: true
    });
  }

  const seen = new Set(activeDbs.map((d) => d.name));
  for (const [name, conn] of Object.entries(getManagedConnections())) {
    if (seen.has(name)) continue;
    seen.add(name);
    activeDbs.push({
      name,
      readyState: conn.readyState,
      state: READY_STATE_LABELS[conn.readyState] || 'unknown',
      isPrimary: false
    });
  }

  return {
    readyState,
    state: READY_STATE_LABELS[readyState] || 'unknown',
    mongooseConnectionsCount: mongoose.connections.length,
    activeDbCount: activeDbs.length,
    activeDbs,
    inFlightPrimary: Boolean(primaryConnectPromise),
    inFlightDbCount: inFlightDbPromises.size,
    poolConfig: getPoolConfig(),
    cmap: { ...metrics.cmap },
    events: {
      connectedCount: metrics.connectedCount,
      disconnectedCount: metrics.disconnectedCount,
      reconnectedCount: metrics.reconnectedCount,
      errorCount: metrics.errorCount,
      lastConnectedAt: metrics.lastConnectedAt,
      lastDisconnectedAt: metrics.lastDisconnectedAt,
      lastError: metrics.lastError
    }
  };
};

/**
 * Gracefully close all MongoDB connections (primary + cached useDb handles).
 */
const shutdown = async () => {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    if (primaryConnectPromise) {
      await primaryConnectPromise.catch(() => {});
    }

    inFlightDbPromises.clear();
    managedDbConnections.clear();

    if (mongoose.connection && mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    } else if (mongoose.connections.length > 0) {
      await mongoose.disconnect().catch(() => {});
    }

    resetActiveCmapPools();
    activeClient = null;
    console.log('[MongoManager] Closed all MongoDB connections gracefully');
  })();

  try {
    await shutdownPromise;
  } finally {
    shutdownPromise = null;
  }
};

module.exports = {
  CENTRAL_DB_NAME,
  connectPrimary,
  getDatabaseConnection,
  getCentralConn,
  getManagedConnections,
  getPoolConfig,
  getConnectionStats,
  withTemporaryConnection,
  shutdown
};
