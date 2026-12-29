import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { portableWorkspace } from './src/server/portable-workspace.mjs';
import { createPortableBackup } from './src/server/portable-backup.mjs';
import { selectBackupFolder } from './src/server/backup-copy.mjs';
import { windowsUpdateChecker } from './src/server/windows-update.mjs';
import { fileURLToPath } from 'node:url';
import { openStorage, validateBackupDatabase } from './storage.mjs';
import { backupBeforeRestore, backupForDownload, backupForSync, createSqliteMutations, quantityRepository } from './src/server/sqlite-mutations.mjs';
import { allocationCatalog, planWarehouseAllocation } from './src/server/warehouse-allocation.mjs';
import { fineAuthConfiguration, loadSupabaseContext, openHostedRuntime } from './src/server/composition/runtime.mjs';
import { hashPassword, verifyPassword } from './password.mjs';
import { warehouseMigrationPath, createPairingReview } from './src/server/warehouse-sync.mjs';
import { createMergeTransport, mergePath } from './src/server/warehouse-merge-http.mjs';
import { serializeMigration, decodeMigration, validateMigration, sendMigration, migrationMaxBytes, migrationEncoding } from './src/server/warehouse-migration.mjs';
import { brandIconResource, brandIconUrl, isBrandIconUrl, normalizeBrandIcon } from './src/server/brand-icon.mjs';
import { createLoginProtection, loginAccountAttemptKey } from './src/server/login-attempts.mjs';
import { executeQuantityImport } from './packages/core/src/application/inventory/execute-quantity-import.mjs';
import { hasMaterialDetails, planMaterialDetails } from './packages/core/src/domain/inventory/material-details.mjs';
import { executeQuantityRegistration, executeWarehouseQuantityRegistration } from './packages/core/src/application/inventory/quantity-registration.mjs';
import { createStockCorrection, executeQuantityCorrection, parseStockCorrection } from './packages/core/src/application/inventory/stock-correction.mjs';
import { monthlyActivity, recentlyUsedMaterialIds, recentDestinations } from './packages/core/src/domain/inventory/activity.mjs';
import { addQuantity, planQuantityMovement } from './packages/core/src/domain/inventory/quantity.mjs';
import { stockAlertSummary } from './packages/core/src/domain/inventory/stock-alert.mjs';
import { normalizedMaterialName } from './packages/core/src/domain/materials/name.mjs';
import {
  addUnitQuantity, assertPositionBalance, assertUnitCapacity, balanceIdentity, inventoryAnomaliesForStore,
  normalizedPositionCode, refreshTrackedMaterialQuantity, totalForUnit, upsertInventoryBalance,
} from './src/server/inventory-balances.mjs';
import { readTransactionsResponse } from './src/server/transaction-read.mjs';
import { stocktakeResponse } from './src/server/stocktake-api.mjs';
import { effectiveStockTransactions, materialTransactionStats } from './src/server/inventory-export.mjs';
import {
  DEFAULT_EXPIRY_WARNING_DAYS,
  inventoryExpiryInfo,
  normalizeExpiryDate,
  normalizeExpiryWarningDays,
} from './packages/core/src/domain/inventory/expiry.mjs';
import {
  balancesForUnit,
  inventoryOverview,
  inventorySummary,
  inventoryUnitDisplayLabel,
  inventoryUnitPayload,
  inventoryUnitPayloads,
  statusesForMaterial,
} from './packages/core/src/domain/inventory/detail.mjs';
import { latestUsableBackup, normalizeInstanceId, readLatestBackupStatus } from './src/server/instance-health.mjs';
import { createBuildInfo, withBuildCapabilities } from './src/server/build-info.mjs';
import { bodyByteLength, decodePathSegment, parseCookies, parseRequestUrl, rejectOversizedBody, responseCanWrite } from './src/server/http-input.mjs';
import { createWarehouseTerminal } from './src/server/warehouse-terminal.mjs';
import { createWarehouseRegistration } from './src/server/warehouse-registration.mjs';
import { warehouseBadgeKey } from './src/server/warehouse-badge-key.mjs';
import { memberBadgePath, ownMemberBadge } from './src/server/member-badge.mjs';
import { equipmentPath, equipmentRequest } from './src/server/equipment.mjs';
import { terminalMembersPath, managementPurpose, publicProfiles, memberCommand, requireMemberAdmin, managementDirectory, mayAssignRole } from './src/server/terminal-directory.mjs';
import { badgePurpose, terminalBadgePath, issueBadgeTicket, lookupBadgeTicket, requireBadgeOwner,
  rememberBadgeTicket, forgetBadgeTicket, fetchTerminalBadge, fetchTerminalMembers } from './src/server/terminal-badge.mjs';
import { acceptMemberLogin, activeGrant, checkMemberLogin, memberVersions, prepareMemberLogin, warehouseLoginPath } from './src/server/warehouse-identity.mjs';
import { authorizeScopedReceiver } from './src/server/warehouse-sync.mjs';
import {
  authorizeWarehouseUpload, bindWarehouseSync, checkWarehouseConnection, createWarehousePull, serveWarehouseBaseline, newWarehouseReceiver,
  getScopedWarehouseBaseline, receiveScopedWarehouseOperation, listWarehouseDevices, pairWarehouseDevice, disableWarehouseDevice,
  normalizeWarehouseRegistration, queueWarehouseOperation, readWarehousePairingCode,
  queueWarehouseRegistration, readWarehouseSyncConfig, receiveWarehouseOperation, retryWarehouseConflict, uploadWarehouseHead, warehouseSyncOverview,
  readInventoryUnitSync, warehousePairingCode, warehouseRegistrationRequestId, warehouseSyncBaselinePath, warehouseSyncReceivePath, warehouseSyncResolvePath, warehouseSyncSettingsPath, warehouseSyncStatus,
} from './src/server/warehouse-sync.mjs';
import { createWarehouseScheduler } from './src/server/warehouse-scheduler.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const packageMetadata = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'));
const coreMetadata = JSON.parse(await readFile(path.join(rootDir, 'packages/core/package.json'), 'utf8'));
const contractsMetadata = JSON.parse(await readFile(path.join(rootDir, 'packages/contracts/package.json'), 'utf8'));
const appVersion = String(process.env.APP_VERSION ?? packageMetadata.version ?? 'dev');
const distDir = path.join(rootDir, 'dist');
const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(rootDir, 'data'));
const port = Number(process.env.PORT ?? 4388);
const host = process.env.HOST ?? '127.0.0.1';
const sqliteBusyTimeoutMs = Number(process.env.SQLITE_BUSY_TIMEOUT_MS ?? 10000);
const parsedBodies = new WeakMap();
const requestIds = new WeakMap();
const requestStorage = new AsyncLocalStorage();
const sessionMaxAgeDays = Number(process.env.SESSION_MAX_AGE_DAYS ?? 15);
if (!Number.isInteger(sessionMaxAgeDays) || sessionMaxAgeDays < 1 || sessionMaxAgeDays > 30) {
  throw new Error('SESSION_MAX_AGE_DAYS 必须是 1-30 之间的整数');
}
const sessionMaxAgeMs = 1000 * 60 * 60 * 24 * sessionMaxAgeDays;
const loginAttemptWindowMs = 1000 * 60 * 15;
const maxLoginAttempts = 8;
const maxClientLoginAttempts = 80;
const loginProtection = createLoginProtection({
  windowMs: loginAttemptWindowMs,
  maxAccountAttempts: maxLoginAttempts,
  maxClientAttempts: maxClientLoginAttempts,
  maxEntries: 10_000,
});
// 组内账号保持易用，不强制字符组合；公网部署仍拒绝过短密码。
const minimumPasswordLength = 8;
const trustProxy = ['1', 'true'].includes(String(process.env.TRUST_PROXY ?? '').toLowerCase());
const warehouseEnabled = process.env.WAREHOUSE_TERMINAL === '1' && host === '127.0.0.1' && !trustProxy;
const portableMode = process.env.OPENLABSTOCK_PORTABLE === '1' && host === '127.0.0.1' && !trustProxy;
const environmentWarehouseSync = readWarehouseSyncConfig(process.env);
const scopedReceiver = process.env.OPENLABSTOCK_WAREHOUSE_BALANCE_PILOT === '1';
let warehouseSyncConfig = environmentWarehouseSync;
const workspaceSlot = portableMode && process.env.OPENLABSTOCK_WORKSPACE;
const workspace = workspaceSlot ? portableWorkspace(path.resolve(dataDir, workspaceSlot === 'connected' ? '../..' : '..')) : null;
if (workspace && workspace.paths(workspaceSlot).dataDir !== dataDir) throw new Error('本机工作区与数据目录不匹配。');
const buildMetadata = {
  appVersion,
  sourceCommit: process.env.OPENLABSTOCK_SOURCE_COMMIT,
  coreVersion: coreMetadata.version,
  contractsVersion: contractsMetadata.version,
};
const buildInfo = createBuildInfo({
  ...buildMetadata,
  deploymentMode: 'self-hosted',
  authMode: 'local',
  storageMode: 'sqlite',
  capabilities: {
    warehouseTerminal: warehouseEnabled,
    warehouseSync: Boolean(environmentWarehouseSync),
  },
});
const currentBuildInfo = () => hostedBuild ?? withBuildCapabilities(buildInfo, {
  warehouseSync: scopedReceiver || Boolean(warehouseSyncConfig),
  ...(scopedReceiver ? { backupRestore: false } : {}),
});
const inventoryUnitOperationPath = /^\/api\/inventory-units\/([^/]+)\/operation$/;
const forceSecureCookies = ['1', 'true'].includes(String(process.env.COOKIE_SECURE ?? '').toLowerCase());
const sessionCookieName = forceSecureCookies ? '__Host-labstock_session' : 'labstock_session';
const fineAuth = fineAuthConfiguration(process.env);
const fineOAuthClientId = fineAuth.clientId;
const fineOAuthOrigin = fineAuth.origin;
const supabaseInternalUrl = fineAuth.internalUrl;
const fineOAuthCentralStart = fineAuth.centralStart;
const fineOAuthDirectEnabled = fineAuth.directEnabled;
const fineOAuthEnabled = fineAuth.enabled;
const fineAuthApiKey = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.ANON_KEY;
const supabaseContext = await loadSupabaseContext(process.env);
const verifySupabaseJwt = supabaseContext?.verifySupabaseJwt ?? (() => {
  throw new Error('Supabase JWT verification is not enabled for this deployment');
});
const checkFineSession = fineOAuthEnabled && supabaseContext
  ? supabaseContext.createSupabaseSessionCheck(supabaseInternalUrl, fineAuthApiKey)
  : undefined;
const revokeFineSession = supabaseInternalUrl && supabaseContext
  ? supabaseContext.createSupabaseSessionRevocation(supabaseInternalUrl, fineAuthApiKey, fineOAuthClientId)
  : async () => false;
// The bridge intentionally uses a zone-scoped cookie. A team workspace starts
// the flow on `team.okklab.com`, while the registered OAuth callback is the
// stable root `okklab.com`. Host-only `__Host-` cookies cannot complete that
// hand-off.
const fineOAuthCookiePrefix = '';
const fineOAuthCookieDomain = String(process.env.FINE_OAUTH_COOKIE_DOMAIN ?? '.okklab.com').trim();
const fineOAuthStateCookie = `${fineOAuthCookiePrefix}labstock_fine_state`;
const fineOAuthVerifierCookie = `${fineOAuthCookiePrefix}labstock_fine_verifier`;
const fineOAuthNextCookie = `${fineOAuthCookiePrefix}labstock_fine_next`;
const fineOAuthAccessCookie = `${fineOAuthCookiePrefix}labstock_fine_access`;
const fineOAuthRefreshCookie = `${fineOAuthCookiePrefix}labstock_fine_refresh`;
const fineOwnerSessionChangeCookie = 'okk_lab_owner_session_change';
const fineOAuthStateMaxAge = 600;
const fineOAuthRefreshMaxAge = 400 * 86400;
const databaseUploadMaxBytes = Number(process.env.DATABASE_UPLOAD_MAX_BYTES ?? 100 * 1024 * 1024);
const jsonBodyMaxBytes = 5_000_000;

function boundedTimeout(name, fallback, minimum, maximum) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

const requestTimeoutMs = boundedTimeout('HTTP_REQUEST_TIMEOUT_MS', 300_000, 30_000, 900_000);
const headersTimeoutMs = boundedTimeout('HTTP_HEADERS_TIMEOUT_MS', 60_000, 5_000, 120_000);
const keepAliveTimeoutMs = boundedTimeout('HTTP_KEEP_ALIVE_TIMEOUT_MS', 5_000, 1_000, 60_000);
if (headersTimeoutMs > requestTimeoutMs) {
  throw new Error('HTTP_HEADERS_TIMEOUT_MS must not exceed HTTP_REQUEST_TIMEOUT_MS');
}
const bootstrapTransactionLimit = 30;
const backupDir = path.resolve(process.env.BACKUP_DIR ?? path.join(dataDir, 'backups'));
const healthDetailToken = String(process.env.HEALTH_DETAIL_TOKEN ?? '');
const instanceId = normalizeInstanceId(process.env.INSTANCE_ID);
const instanceExpiresAt = String(process.env.INSTANCE_EXPIRES_AT ?? '').trim();
const instanceExpiresAtMs = instanceExpiresAt ? Date.parse(instanceExpiresAt) : null;
if (instanceExpiresAt && !Number.isFinite(instanceExpiresAtMs)) {
  throw new Error('INSTANCE_EXPIRES_AT 必须是有效的 ISO 8601 时间');
}
const restoreAuthorizations = new Map();
const staticFileCache = new Map();
let maintenanceMode = false;
if (!Number.isInteger(databaseUploadMaxBytes) || databaseUploadMaxBytes < 1_000_000 || databaseUploadMaxBytes > 500 * 1024 * 1024) {
  throw new Error('DATABASE_UPLOAD_MAX_BYTES must be an integer between 1 MB and 500 MB');
}
let storage;
const mutations = createSqliteMutations(() => storage, requestStorage);
const { enqueueMutation, withStorageMutation } = mutations;
const checkWindowsUpdate = workspace ? windowsUpdateChecker(appVersion) : null;
let changingBackupFolder = false;

async function backupStatus() {
  const manual = await readLatestBackupStatus(backupDir);
  if (!automaticBackup) return { backup: manual };
  const automatic = await automaticBackup.status();
  const latest = latestUsableBackup(manual, automatic);
  return { backup: latest, automaticBackup: automatic };
}
let sharedPostgresRuntime;

const defaultSettings = Object.freeze({
  appName: 'OpenLabStock',
  labName: '实验室耗材管理系统',
  brandIcon: '',
  alertPreferences: Object.freeze({
    showOutOfStock: true,
    showLowStock: true,
    showExpiry: true,
  }),
});

const defaultInventoryStatusBlueprints = Object.freeze([
  { code: 'new', name: '全新', usable: true, terminal: false, sortOrder: 10 },
  { code: 'active', name: '已启用', usable: true, terminal: false, sortOrder: 20 },
  { code: 'unavailable', name: '不可用', usable: false, terminal: true, sortOrder: 30 },
]);

const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.webp': 'image/webp',
};

const securityHeaders = Object.freeze({
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(self), geolocation=(), microphone=()',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
});

function clientAddress(request) {
  const forwarded = request.headers['x-forwarded-for'];
  if (trustProxy && typeof forwarded === 'string') return forwarded.split(',')[0].trim();
  return request.socket.remoteAddress ?? 'unknown';
}

function healthTokenMatches(suppliedToken) {
  if (!healthDetailToken || !suppliedToken) return false;
  const expected = createHash('sha256').update(healthDetailToken).digest();
  const supplied = createHash('sha256').update(String(suppliedToken)).digest();
  return timingSafeEqual(expected, supplied);
}

function instanceEntitlementExpired() {
  return instanceExpiresAtMs !== null && Date.now() >= instanceExpiresAtMs;
}

function loginAttemptState(request, username, scope = '') {
  const clientKey = clientAddress(request);
  return loginProtection.check(clientKey, loginAccountAttemptKey(clientKey, username, scope));
}

function secureCookieSuffix(request) {
  const forwardedHttps = trustProxy && String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase() === 'https';
  return forceSecureCookies || forwardedHttps ? '; Secure' : '';
}

function allowsStateChange(request) {
  if (String(request.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return false;
  const origin = request.headers.origin;
  if (!origin) return true;
  const forwardedHttps = trustProxy && String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase() === 'https';
  const protocol = forceSecureCookies || forwardedHttps ? 'https' : 'http';
  try {
    return new URL(String(origin)).origin === `${protocol}://${request.headers.host}`;
  } catch {
    return false;
  }
}

function makeUser(username, password, name, role, groupId) {
  return { id: randomUUID(), username, name, note: '', role, groupId, tagIds: [], active: true, ...hashPassword(password), lastLoginAt: null };
}

function createDefaultStore() {
  const now = new Date().toISOString();
  const production = process.env.NODE_ENV === 'production';
  const initialAdminPassword = production ? String(process.env.INITIAL_ADMIN_PASSWORD ?? '') : 'admin123';
  if (production && (initialAdminPassword.length < minimumPasswordLength || initialAdminPassword.length > 128)) {
    throw new Error('首次生产启动必须通过 INITIAL_ADMIN_PASSWORD 设置 8-128 位管理员密码');
  }
  const defaultGroup = { id: randomUUID(), name: '默认组', isDefault: true };
  const admin = makeUser(portableMode ? 'warehouse-admin' : 'admin', initialAdminPassword, production ? '系统管理员' : '林小满', 'admin', defaultGroup.id);
  if (production) {
    return {
      settings: { ...defaultSettings },
      groups: [defaultGroup],
      tags: [],
      users: [admin],
      materials: [],
      transactions: [],
      inventoryStatuses: [],
      inventoryUnits: [],
      inventoryUnitBalances: [],
      inventoryEvents: [],
    };
  }
  const member = makeUser('student', 'demo123', '周子涵', 'member', defaultGroup.id);
  const tags = [
    { id: randomUUID(), name: '采购负责人' },
    { id: randomUUID(), name: '危化品' },
  ];
  admin.tagIds = [tags[0].id];
  member.tagIds = [tags[1].id];
  const materials = [
    { id: randomUUID(), name: 'PE 手套（无粉）', category: '防护用品', quantity: 12, safetyStock: 30, expiryWarningDays: DEFAULT_EXPIRY_WARNING_DAYS, unit: '盒', spec: '100 只/盒', updatedAt: now },
    { id: randomUUID(), name: '移液枪头 200 μL', category: '塑料耗材', quantity: 18, safetyStock: 25, expiryWarningDays: DEFAULT_EXPIRY_WARNING_DAYS, unit: '盒', spec: '96 支/盒', updatedAt: now },
    { id: randomUUID(), name: '无水乙醇', category: '化学试剂', quantity: 7, safetyStock: 10, expiryWarningDays: DEFAULT_EXPIRY_WARNING_DAYS, unit: '瓶', spec: '500 mL/瓶', updatedAt: now },
    { id: randomUUID(), name: '玻璃样品瓶', category: '玻璃器皿', quantity: 86, safetyStock: 30, expiryWarningDays: DEFAULT_EXPIRY_WARNING_DAYS, unit: '个', spec: '20 mL/个', updatedAt: now },
    { id: randomUUID(), name: '铝箔纸', category: '包装耗材', quantity: 42, safetyStock: 20, expiryWarningDays: DEFAULT_EXPIRY_WARNING_DAYS, unit: '卷', spec: '30 cm × 10 m', updatedAt: now },
  ];
  const byName = Object.fromEntries(materials.map((item) => [item.name, item]));
  return {
    settings: { ...defaultSettings },
    groups: [defaultGroup],
    tags,
    users: [admin, member],
    materials,
    transactions: [
      { id: randomUUID(), type: 'in', materialId: byName['无水乙醇'].id, materialName: '无水乙醇', quantity: 24, unit: '瓶', userId: member.id, userName: member.name, counterparty: '采购单 CG-0821', note: '采购到货', occurredAt: now },
      { id: randomUUID(), type: 'out', materialId: byName['移液枪头 200 μL'].id, materialName: '移液枪头 200 μL', quantity: 3, unit: '盒', userId: admin.id, userName: admin.name, counterparty: '项目 CELL-04', note: '细胞实验', occurredAt: new Date(Date.now() - 86_400_000).toISOString() },
      { id: randomUUID(), type: 'in', materialId: byName['PE 手套（无粉）'].id, materialName: 'PE 手套（无粉）', quantity: 20, unit: '盒', userId: admin.id, userName: admin.name, counterparty: '采购单 CG-0818', note: '月初补货', occurredAt: new Date(Date.now() - 2 * 86_400_000).toISOString() },
    ],
    inventoryStatuses: [],
    inventoryUnits: [],
    inventoryUnitBalances: [],
    inventoryEvents: [],
  };
}

function normalizeStore(input) {
  const store = input && typeof input === 'object' ? input : {};
  const settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  const requestedAppName = String(settings.appName ?? '').trim();
  const requestedAlertPreferences = settings.alertPreferences && typeof settings.alertPreferences === 'object'
    ? settings.alertPreferences
    : {};
  store.settings = {
    appName: requestedAppName || defaultSettings.appName,
    labName: String(settings.labName ?? '').trim() || defaultSettings.labName,
    brandIcon: typeof settings.brandIcon === 'string' ? settings.brandIcon : defaultSettings.brandIcon,
    alertPreferences: {
      showOutOfStock: requestedAlertPreferences.showOutOfStock !== false,
      showLowStock: requestedAlertPreferences.showLowStock !== false,
      showExpiry: requestedAlertPreferences.showExpiry !== false,
    },
  };
  store.groups = Array.isArray(store.groups) && store.groups.length
    ? store.groups
    : [{ id: randomUUID(), name: '默认组', isDefault: true }];
  store.tags = Array.isArray(store.tags) ? store.tags : [];
  store.users = Array.isArray(store.users) ? store.users : [];
  store.materials = Array.isArray(store.materials) ? store.materials : [];
  store.transactions = Array.isArray(store.transactions) ? store.transactions : [];
  store.inventoryStatuses = Array.isArray(store.inventoryStatuses) ? store.inventoryStatuses : [];
  store.inventoryUnits = Array.isArray(store.inventoryUnits) ? store.inventoryUnits : [];
  store.inventoryUnitBalances = Array.isArray(store.inventoryUnitBalances) ? store.inventoryUnitBalances : [];
  store.inventoryEvents = Array.isArray(store.inventoryEvents) ? store.inventoryEvents : [];

  const defaultGroup = store.groups.find((group) => group.isDefault) ?? store.groups[0];
  store.groups.forEach((group) => { group.isDefault = group.id === defaultGroup.id; });
  const validTagIds = new Set(store.tags.map((tag) => tag.id));
  store.users.forEach((user) => {
    if (!store.groups.some((group) => group.id === user.groupId)) user.groupId = defaultGroup.id;
    if (typeof user.note !== 'string') user.note = '';
    user.tagIds = [...new Set(Array.isArray(user.tagIds) ? user.tagIds.filter((tagId) => validTagIds.has(tagId)) : [])];
  });
  store.materials.forEach((material) => {
    material.active = material.active !== false;
    material.trackingMode = ['quantity', 'stateful', 'tracked'].includes(material.trackingMode) ? material.trackingMode : 'quantity';
    material.expiryWarningDays = normalizeExpiryWarningDays(material.expiryWarningDays);
    material.positionCodeHelp = typeof material.positionCodeHelp === 'string' ? material.positionCodeHelp : '';
    material.storageLocation ??= '';
    material.materialNote ??= '';
    material.usageContextHelp = typeof material.usageContextHelp === 'string' ? material.usageContextHelp : '';
  });
  const usersById = new Map(store.users.map((user) => [user.id, user]));
  const groupsById = new Map(store.groups.map((group) => [group.id, group]));
  store.transactions.forEach((record) => {
    const transactionUser = usersById.get(record.userId);
    const transactionGroup = transactionUser ? groupsById.get(transactionUser.groupId) : null;
    if (typeof record.groupId !== 'string') record.groupId = transactionGroup?.id ?? '';
    if (typeof record.groupName !== 'string') record.groupName = transactionGroup?.name ?? '';
    if (!['manual', 'inventory_adjustment'].includes(record.sourceType)) {
      record.sourceType = record.counterparty === 'Excel 批量导入' ? 'inventory_adjustment' : 'manual';
    }
    record.operation = ['stock', 'dispose'].includes(record.operation) ? record.operation : 'stock';
    record.inventoryUnitId = typeof record.inventoryUnitId === 'string' ? record.inventoryUnitId : '';
    record.inventoryUnitLabel = typeof record.inventoryUnitLabel === 'string' ? record.inventoryUnitLabel : '';
    record.statusId = typeof record.statusId === 'string' ? record.statusId : '';
    record.statusName = typeof record.statusName === 'string' ? record.statusName : '';
    record.accessScope = typeof record.accessScope === 'string' ? record.accessScope : '';
    record.ownerUserId = typeof record.ownerUserId === 'string' ? record.ownerUserId : '';
    record.ownerName = typeof record.ownerName === 'string' ? record.ownerName : '';
    record.positionCode = typeof record.positionCode === 'string' ? record.positionCode : '';
    record.correctionOfId = typeof record.correctionOfId === 'string' ? record.correctionOfId : '';
  });
  store.inventoryStatuses.forEach((status) => {
    status.code = String(status.code ?? '').trim();
    status.name = String(status.name ?? '').trim();
    status.usable = status.usable !== false;
    status.terminal = status.terminal === true;
    status.active = status.active !== false;
    status.sortOrder = Number.isInteger(status.sortOrder) ? status.sortOrder : 0;
  });
  store.inventoryUnits.forEach((unit) => {
    unit.unitType = ['aggregate', 'lot', 'container', 'position'].includes(unit.unitType) ? unit.unitType : 'lot';
    unit.label = String(unit.label ?? '').trim();
    unit.positionCode = String(unit.positionCode ?? '').trim();
    unit.capacity = Number.isFinite(Number(unit.capacity)) && Number(unit.capacity) >= 0 ? Number(unit.capacity) : 0;
    try { unit.expiryDate = normalizeExpiryDate(unit.expiryDate); } catch { unit.expiryDate = ''; }
    unit.note = String(unit.note ?? '').trim();
    unit.active = unit.active !== false;
    unit.createdAt = typeof unit.createdAt === 'string' ? unit.createdAt : new Date().toISOString();
    unit.updatedAt = typeof unit.updatedAt === 'string' ? unit.updatedAt : unit.createdAt;
  });
  store.inventoryUnitBalances = store.inventoryUnitBalances.filter((balance) => {
    balance.accessScope = balance.accessScope === 'user' ? 'user' : 'shared';
    balance.ownerUserId = String(balance.ownerUserId ?? '');
    balance.positionCode = String(balance.positionCode ?? '').trim();
    balance.quantity = Number(balance.quantity);
    return balance.inventoryUnitId && balance.statusId && Number.isFinite(balance.quantity) && balance.quantity > 0
      && (balance.accessScope === 'shared' ? balance.ownerUserId === '' : balance.ownerUserId !== '');
  });
  store.inventoryEvents.forEach((event) => {
    event.eventType = ['use', 'use_correction', 'state_change', 'access_change', 'transfer', 'dispose', 'adjustment'].includes(event.eventType) ? event.eventType : 'adjustment';
    event.quantity = Number(event.quantity);
    event.counterparty = String(event.counterparty ?? '').trim();
    event.note = String(event.note ?? '').trim();
    event.correctionOfId = String(event.correctionOfId ?? '');
    event.fromPositionCode = String(event.fromPositionCode ?? '').trim();
    event.toPositionCode = String(event.toPositionCode ?? '').trim();
  });
  return store;
}

async function readStore() {
  const view = requestStorage.getStore() ?? storage.readView;
  // A bootstrap/read endpoint needs one SQLite snapshot for every table.
  // Without the read transaction, a concurrent WAL writer could make
  // materials, balances, users and transactions come from different moments.
  if (typeof view.readStoreSnapshot === 'function') {
    return normalizeStore(view.readStoreSnapshot().store);
  }
  return normalizeStore(view.readStore());
}

async function writeStore(command) {
  const view = requestStorage.getStore();
  if (!view?.writeStore) throw new Error('Write attempted outside a database transaction');
  if (!command || typeof command !== 'object') throw new Error('Invalid write command');
  const normalizedCommand = command.operation === 'syncStore'
    ? { operation: 'syncStore', store: normalizeStore(command.store) }
    : command;
  view.writeStore(normalizedCommand);
}

function sendJson(response, statusCode, body, headers = {}) {
  if (!responseCanWrite(response)) return false;
  try {
    response.writeHead(statusCode, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    response.end(JSON.stringify(body));
    return true;
  } catch (error) {
    if (isResponseClosedError(error)) return false;
    throw error;
  }
}

function cookieValue(request, name) {
  return parseCookies(request.headers.cookie)[name] ?? '';
}

function cookieOptions(maxAge) {
  const secure = forceSecureCookies || trustProxy ? '; Secure' : '';
  const domain = fineOAuthCookieDomain ? `; Domain=${fineOAuthCookieDomain}` : '';
  return `Path=/; Max-Age=${Math.max(0, Math.floor(maxAge))}; HttpOnly; SameSite=Lax${domain}${secure}`;
}

function clearCookieHeader(name) {
  const secure = forceSecureCookies || trustProxy ? '; Secure' : '';
  const domain = fineOAuthCookieDomain ? `; Domain=${fineOAuthCookieDomain}` : '';
  return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${domain}${secure}`;
}

function publicRequestOrigin(request) {
  const forwardedProto = trustProxy
    ? String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
    : '';
  const protocol = forwardedProto === 'https' || forceSecureCookies ? 'https' : 'http';
  const host = String(request.headers.host ?? '').trim();
  if (!host || /[\u0000-\u0020/\\@]/u.test(host) || host.length > 253) return '';
  return `${protocol}://${host}`;
}

function fineOAuthRedirectUri(request) {
  const configured = String(process.env.FINE_LAB_OAUTH_REDIRECT_URI ?? '').trim();
  if (configured) return configured;
  return 'https://okklab.com/auth/fine/callback';
}

function oauthCookieHeaders({ state = '', verifier = '', next = '', accessToken = '', refreshToken = '', clear = false } = {}) {
  const cookies = [];
  if (clear || state) cookies.push(`${fineOAuthStateCookie}=${encodeURIComponent(state)}; ${cookieOptions(clear ? 0 : fineOAuthStateMaxAge).replace(/^;/u, '')}`);
  if (clear || verifier) cookies.push(`${fineOAuthVerifierCookie}=${encodeURIComponent(verifier)}; ${cookieOptions(clear ? 0 : fineOAuthStateMaxAge).replace(/^;/u, '')}`);
  if (clear || next) cookies.push(`${fineOAuthNextCookie}=${encodeURIComponent(next)}; ${cookieOptions(clear ? 0 : fineOAuthStateMaxAge).replace(/^;/u, '')}`);
  if (clear || accessToken) cookies.push(`${fineOAuthAccessCookie}=${encodeURIComponent(accessToken)}; ${cookieOptions(clear ? 0 : 3600).replace(/^;/u, '')}`);
  if (clear || refreshToken) cookies.push(`${fineOAuthRefreshCookie}=${encodeURIComponent(refreshToken)}; ${cookieOptions(clear ? 0 : fineOAuthRefreshMaxAge).replace(/^;/u, '')}`);
  return cookies;
}

function fineOAuthState(request) {
  const state = cookieValue(request, fineOAuthStateCookie);
  const verifier = cookieValue(request, fineOAuthVerifierCookie);
  if (!state || !verifier || !/^[A-Za-z0-9_-]{43}$/u.test(state) || !/^[A-Za-z0-9_-]{43}$/u.test(verifier)) return null;
  return { state, verifier };
}

function safeFineOAuthNext(value) {
  try {
    const target = new URL(String(value ?? ''), 'https://okklab.com/');
    if (target.protocol !== 'https:' || (target.hostname !== 'okklab.com' && !target.hostname.endsWith('.okklab.com'))) return '';
    return target.href;
  } catch {
    return '';
  }
}

function fineOAuthNextTarget(request) {
  const parsed = parseRequestUrl(request);
  const requested = String(parsed.searchParams.get('next') ?? '').trim();
  const origin = publicRequestOrigin(request) || 'https://okklab.com';
  let candidate = `${origin}/`;
  try {
    if (requested) candidate = new URL(requested, origin).href;
  } catch {
    candidate = `${origin}/`;
  }
  return safeFineOAuthNext(candidate) || '/';
}

function fineOAuthBearerRequest(request) {
  const accessToken = cookieValue(request, fineOAuthAccessCookie);
  if (!accessToken) return request;
  const headers = { ...request.headers, authorization: `Bearer ${accessToken}` };
  const wrapped = Object.create(request);
  wrapped.headers = headers;
  return wrapped;
}

async function hasFineSession(request) {
  const token = cookieValue(request, fineOAuthAccessCookie);
  if (!token || !checkFineSession) return false;
  try {
    return await checkFineSession({ token, claims: verifySupabaseJwt(token, sharedPostgresRuntime?.jwtOptions) });
  } catch {
    return false;
  }
}

async function exchangeFineOAuthCode({ code, verifier, redirectUri }) {
  if (!fineOAuthDirectEnabled || !code || !verifier || !redirectUri) return null;
  try {
    const response = await fetch(`${supabaseInternalUrl}/auth/v1/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: fineOAuthClientId,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const grant = await response.json();
    if (typeof grant?.access_token !== 'string' || typeof grant?.refresh_token !== 'string') return null;
    return grant;
  } catch {
    return null;
  }
}

function sendFineOAuthLogin(response, request) {
  if (!fineOAuthEnabled) return sendJson(response, 404, { error: '统一登录暂未配置' });
  const next = fineOAuthNextTarget(request);
  if (fineOAuthCentralStart) {
    try {
      const central = new URL(fineOAuthCentralStart);
      central.searchParams.set('next', next);
      response.writeHead(303, {
        ...securityHeaders,
        Location: central.href,
        'Cache-Control': 'no-store',
      });
      response.end();
      return true;
    } catch {
      return sendJson(response, 503, { error: '统一登录入口配置不可用' });
    }
  }
  if (!fineOAuthDirectEnabled) return sendJson(response, 404, { error: '统一登录暂未配置' });
  const redirectUri = fineOAuthRedirectUri(request);
  if (!redirectUri) return sendJson(response, 400, { error: '统一登录回调地址不可用' });
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorize = new URL(`${fineOAuthOrigin}/auth/v1/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code', client_id: fineOAuthClientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: 'S256', scope: 'email', state,
  }).toString();
  response.writeHead(303, {
    ...securityHeaders,
    Location: authorize.href,
    'Cache-Control': 'no-store',
    'Set-Cookie': oauthCookieHeaders({ state, verifier, next }),
  });
  response.end();
  return true;
}

async function handleFineOAuthCallback(request, response, url) {
  const stateData = fineOAuthState(request);
  const state = String(url.searchParams.get('state') ?? '');
  if (!stateData || stateData.state !== state || url.searchParams.getAll('state').length !== 1) {
    return sendJson(response, 400, { error: '统一登录状态已失效，请重新开始登录' });
  }
  const code = url.searchParams.get('code');
  if (url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1 || !code) {
    return sendJson(response, 400, { error: '统一登录未完成' });
  }
  const grant = await exchangeFineOAuthCode({ code, verifier: stateData.verifier, redirectUri: fineOAuthRedirectUri(request) });
  if (!grant) return sendJson(response, 503, { error: '账号服务暂时不可用，请稍后重试登录' });
  const headers = oauthCookieHeaders({ accessToken: grant.access_token, refreshToken: grant.refresh_token, clear: false });
  headers.push(clearCookieHeader(fineOAuthStateCookie), clearCookieHeader(fineOAuthVerifierCookie), clearCookieHeader(fineOAuthNextCookie));
  const next = cookieValue(request, fineOAuthNextCookie) || '/';
  const safeNext = safeFineOAuthNext(next) ? next : '/';
  response.writeHead(303, { ...securityHeaders, Location: safeNext, 'Cache-Control': 'no-store', 'Set-Cookie': headers });
  response.end();
  return true;
}

async function endFineSession(request) {
  const access = cookieValue(request, fineOAuthAccessCookie);
  const refresh = cookieValue(request, fineOAuthRefreshCookie);
  const cookies = oauthCookieHeaders({ clear: true });
  if (!access && !refresh) return { cookies, complete: true };
  const notice = randomBytes(16).toString('base64url');
  const domain = fineOAuthCookieDomain ? `; Domain=${fineOAuthCookieDomain}` : '';
  cookies.push(`${fineOwnerSessionChangeCookie}=${notice}; Path=/; Max-Age=${fineOAuthRefreshMaxAge}; SameSite=Lax${domain}${secureCookieSuffix(request)}`);
  return { cookies, complete: await revokeFineSession(access, refresh) };
}

async function handleFineOAuthLogout(request, response) {
  const { cookies, complete } = await endFineSession(request);
  if (!complete) {
    return sendJson(response, 503, { error: '此浏览器已退出，暂时无法确认服务器会话已撤销。' }, { 'Set-Cookie': cookies });
  }
  response.writeHead(303, {
    ...securityHeaders,
    Location: '/',
    'Cache-Control': 'no-store',
    'Set-Cookie': cookies,
  });
  response.end();
  return true;
}

function isResponseClosedError(error) {
  const code = String(error?.code ?? '');
  return code === 'ERR_STREAM_DESTROYED'
    || code === 'ECONNRESET'
    || code === 'EPIPE'
    || /socket hang up|socket is closed|response (?:closed|destroyed)/i.test(String(error?.message ?? ''));
}

function publicSettings(settings) {
  const icon = brandIconResource(settings?.brandIcon);
  return {
    appName: String(settings?.appName ?? defaultSettings.appName),
    labName: String(settings?.labName ?? defaultSettings.labName),
    brandIcon: icon ? brandIconUrl(icon.version) : '',
    ...(portableMode ? { loginUsername: 'warehouse-admin' } : {}),
    ...(warehouseSyncConfig?.mode === 'terminal' ? { pairedTerminal: true } : {}),
    ...(workspace ? { workspaceLabel: warehouseSyncConfig ? '已配对' : workspaceSlot === 'connected' ? '等待配对' : '本机数据' } : {}),
  };
}

function sendBytes(request, response, status, body, headers) {
  if (!responseCanWrite(response)) return false;
  try {
    response.writeHead(status, {
      ...securityHeaders,
      // A 304 has no body. Some clients discard the connection if it advertises the full length.
      ...(body && status !== 304 && { 'Content-Length': body.length }),
      ...headers,
    });
    response.end(request.method === 'HEAD' || status === 304 ? undefined : body);
    return true;
  } catch (error) {
    if (isResponseClosedError(error)) return false;
    throw error;
  }
}

function sendBrandIcon(request, response, settings, requestedVersion) {
  const icon = brandIconResource(settings?.brandIcon);
  if (!icon || requestedVersion !== icon.version) return sendJson(response, 404, { error: '图标版本不存在' });
  const headers = {
    'Content-Type': icon.contentType,
    'Cache-Control': 'public, max-age=31536000, immutable',
    ETag: icon.etag,
  };
  if (request.headers['if-none-match'] === icon.etag) return sendBytes(request, response, 304, icon.body, headers);
  return sendBytes(request, response, 200, icon.body, headers);
}

function sendDownload(response, body, filename, contentType = 'application/octet-stream') {
  if (!responseCanWrite(response)) return false;
  try {
    response.writeHead(200, {
      ...securityHeaders,
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    response.end(body);
    return true;
  } catch (error) {
    if (isResponseClosedError(error)) return false;
    throw error;
  }
}

function getSession(request) {
  const token = parseCookies(request.headers.cookie)[sessionCookieName];
  if (!token) return null;
  const session = (requestStorage.getStore() ?? storage.readView).getSession(token);
  if (!session || session.expires_at <= Date.now()) return null;
  if (warehouseSyncConfig?.mode === 'terminal') {
    const sync = (requestStorage.getStore() ?? storage.readView).warehouseSync;
    const maintenance = sync.isLocalSetupOwner(session.user_id) || (!sync.settings() && session.user_id === sync.ownerId());
    if (!maintenance && !activeGrant(sync.loginFor(session.user_id))) return null;
  }
  return { userId: session.user_id, expiresAt: session.expires_at };
}

function getActiveReadUser(request) {
  const session = getSession(request);
  const user = session ? storage.readView.readActiveUser(session.userId) : null;
  return { session, user };
}

function cleanupRestoreAuthorizations() {
  const now = Date.now();
  for (const [token, authorization] of restoreAuthorizations) {
    if (authorization.expiresAt <= now) restoreAuthorizations.delete(token);
  }
}

async function handleDatabaseBackup(request, response) {
  const { session, user } = getActiveReadUser(request);
  if (!session || !user) return sendJson(response, 401, { error: '请先登录' });
  if (!isOwner(user)) return sendJson(response, 403, { error: '只有系统管理员可以下载数据库备份' });
  const { summary, body } = await backupForDownload(storage, backupDir);
  const stamp = new Date().toISOString().replaceAll(/[-:]/g, '').replace('T', '-').replace(/\.\d{3}Z$/, 'Z');
  writeStandaloneAuditLog(standaloneAuditLog(request, user, {
    action: 'database.backup_download',
    targetType: 'database',
    targetId: 'primary',
    summary: '下载主数据库一致性备份',
    after: { schemaVersion: summary.schemaVersion, users: summary.users, materials: summary.materials, transactions: summary.transactions },
  }));
  return sendDownload(response, body, `OpenLabStock-database-${stamp}.sqlite`, 'application/vnd.sqlite3');
}

async function handleDatabaseRestore(request, response, body, authorization) {
  if (storage.readView.warehouseSync.pendingMerge()) return sendJson(response, 409, { error: '请先核对上次合并的回执。' });
  const { session, user } = getActiveReadUser(request);
  if (!session || !user) return sendJson(response, 401, { error: '请先登录' });
  if (!isOwner(user)) return sendJson(response, 403, { error: '只有系统管理员可以恢复数据库' });
  if (!authorization || authorization.userId !== user.id || authorization.expiresAt <= Date.now()) {
    return sendJson(response, 401, { error: '恢复授权已失效，请重新输入当前密码' });
  }
  if (body.length < 16 || body.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0') {
    return sendJson(response, 400, { error: '文件不是有效的 SQLite 数据库' });
  }

  const temporaryPath = path.join(dataDir, '.restore-upload-' + randomBytes(12).toString('base64url') + '.sqlite');
  const databasePath = storage.databasePath;
  const rollbackPath = path.join(dataDir, `.restore-rollback-${randomUUID()}.sqlite`);
  let temporaryMoved = false;
  let previousMoved = false;
  let currentStorageClosed = false;
  try {
    await writeFile(temporaryPath, body, { flag: 'wx', mode: 0o600 });
    if (warehouseSyncConfig) return sendJson(response, 409, { error: '补传试点数据库需停止服务后按试点恢复流程处理。' });
    const summary = validateBackupDatabase(temporaryPath, { clearSessions: true, allowWarehouseBinding: false });
    await backupBeforeRestore(storage, backupDir);

    storage.close();
    storage = null;
    currentStorageClosed = true;
    await rename(databasePath, rollbackPath);
    previousMoved = true;
    await unlink(`${databasePath}-wal`).catch(() => undefined);
    await unlink(`${databasePath}-shm`).catch(() => undefined);
    await rename(temporaryPath, databasePath);
    temporaryMoved = true;
    storage = await openStorage({ dataDir, createDefaultStore, normalizeStore, busyTimeoutMs: sqliteBusyTimeoutMs });
    warehouseTerminal.clear();
    writeStandaloneAuditLog(standaloneAuditLog(request, user, {
      action: 'database.restore',
      targetType: 'database',
      targetId: 'primary',
      summary: '恢复主数据库并清除全部登录会话',
      after: { schemaVersion: summary.schemaVersion, users: summary.users, materials: summary.materials, transactions: summary.transactions },
    }));
    await automaticBackup?.archiveBeforeSwitch();
    restoreAuthorizations.clear();
    await unlink(rollbackPath).catch(() => undefined);
    return sendJson(response, 200, {
      ok: true,
      summary,
      message: '数据库已恢复，所有账号需要重新登录',
    }, {
      'Set-Cookie': `${sessionCookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookieSuffix(request)}`,
    });
  } catch (error) {
    if (currentStorageClosed) {
      if (storage) {
        try { storage.close(); } catch {}
        storage = null;
      }
      try {
        // Reopen only after a confirmed rollback. Never create a new ledger or
        // serve the failed upload if the original cannot be put back.
        if (previousMoved) {
          if (temporaryMoved) await unlink(databasePath);
          for (const suffix of ['-wal', '-shm']) {
            await unlink(databasePath + suffix).catch(failure => {
              if (failure.code !== 'ENOENT') throw failure;
            });
          }
          await rename(rollbackPath, databasePath);
        }
        storage = await openStorage({ dataDir, createDefaultStore, normalizeStore, busyTimeoutMs: sqliteBusyTimeoutMs });
      } catch (reopenError) {
        console.error('Failed to reopen database after restore rollback', reopenError);
        return sendJson(response, 503, { error: '恢复中断，原库未能重新打开，已暂停服务。请保留整个数据目录和恢复前备份，联系管理员离线核对。' });
      }
    }
    const reason = /malformed|not a database/i.test(error.message)
      ? '备份文件损坏或不完整，请换一份备份。' : error.message;
    throw Object.assign(new Error(`数据库恢复失败，原数据库已保留：${reason}`), { statusCode: 400 });
  } finally {
    if (!temporaryMoved) await unlink(temporaryPath).catch(() => undefined);
  }
}

function clearSessionsForUser(userId, exceptToken = '') {
  const view = requestStorage.getStore();
  if (!view?.clearSessionsForUser) throw new Error('Session mutation attempted outside a database transaction');
  view.clearSessionsForUser(userId, exceptToken);
  warehouseTerminal.clearMember(userId);
}

function createBufferedResponse() {
  let statusCode = 200;
  let headers = {};
  let body = '';
  return {
    response: {
      writeHead(code, nextHeaders = {}) {
        statusCode = code;
        headers = nextHeaders;
      },
      end(nextBody = '') {
        body = nextBody;
      },
    },
    flush(response) {
      if (!responseCanWrite(response)) return false;
      try {
        response.writeHead(statusCode, headers);
        response.end(body);
        return true;
      } catch (error) {
        if (isResponseClosedError(error)) return false;
        throw error;
      }
    },
    result() {
      let payload = {};
      try { payload = body ? JSON.parse(String(body)) : {}; } catch {}
      return { statusCode, headers, body, payload };
    },
  };
}

function isDatabaseBusy(error) {
  return String(error?.code ?? '').toUpperCase().includes('BUSY')
    || /database is locked|database table is locked|database is busy/i.test(String(error?.message ?? ''));
}

async function readJsonBody(request) {
  if (parsedBodies.has(request)) return parsedBodies.get(request);
  rejectOversizedBody(request, jsonBodyMaxBytes, '请求内容过大');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += bodyByteLength(chunk);
    if (size > jsonBodyMaxBytes) {
      request.resume();
      throw Object.assign(new Error('请求内容过大'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  if (!chunks.length) {
    parsedBodies.set(request, {});
    return {};
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    parsedBodies.set(request, body);
    return body;
  } catch {
    throw Object.assign(new Error('请求内容不是有效 JSON'), { statusCode: 400 });
  }
}

async function readBinaryBody(request, maxBytes = databaseUploadMaxBytes) {
  rejectOversizedBody(request, maxBytes, '数据库文件超过允许大小限制');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += bodyByteLength(chunk);
    if (size > maxBytes) {
      request.resume();
      throw Object.assign(new Error('数据库文件超过允许大小限制'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function publicUser(user) {
  return { id: user.id, username: user.username, name: user.name, note: user.note, role: user.role, groupId: user.groupId, tagIds: user.tagIds ?? [], active: user.active, lastLoginAt: user.lastLoginAt, isOwner: Boolean(user.isOwner) };
}

function directoryUser(user) {
  return { id: user.id, name: user.name, note: user.note, role: user.role, groupId: user.groupId, tagIds: user.tagIds ?? [], isOwner: Boolean(user.isOwner) };
}

const isOwner = (user) => Boolean(user.isOwner);
const isSystemAdmin = (user) => user.role === 'admin' && isOwner(user);
const isInventoryAdmin = (user) => user.role === 'inventory';
const canManageInventory = (user) => isSystemAdmin(user) || isInventoryAdmin(user);
const canManageMembers = canManageInventory;
const canManageSettings = (user) => isSystemAdmin(user);
const canViewAllTransactions = () => true;
const compareUsersByName = (left, right) => left.name.localeCompare(right.name, 'zh-CN-u-co-pinyin', {
  numeric: true,
  sensitivity: 'base',
}) || String(left.username ?? '').localeCompare(String(right.username ?? ''), 'en', { sensitivity: 'base' });
const canManageUser = (actor, target) => canManageMembers(actor) && (isOwner(actor) || (!isOwner(target) && target.role === 'member'));
const managedAccounts = (store, user) => managementDirectory(
  store.users.map(publicUser).sort(compareUsersByName), user.id, isOwner(user) ? 'owner' : user.role,
);
function similarMaterial(store, name, exceptId = '') {
  const normalized = normalizedMaterialName(name);
  return normalized
    ? store.materials.find((material) => material.id !== exceptId && normalizedMaterialName(material.name) === normalized)
    : null;
}

function matchesInventorySearch(value, query) {
  const haystack = String(value ?? '').toLocaleLowerCase('zh-CN');
  return String(query ?? '').trim().toLocaleLowerCase('zh-CN').split(/\s+/).filter(Boolean).every((term) => haystack.includes(term));
}

function ensureDefaultInventoryStatuses(store, materialId) {
  const existing = statusesForMaterial(store, materialId, { includeInactive: true });
  if (existing.length) return existing;
  const statuses = defaultInventoryStatusBlueprints.map((blueprint) => ({
    id: randomUUID(),
    materialId,
    ...blueprint,
    active: true,
  }));
  store.inventoryStatuses.push(...statuses);
  return statuses;
}

function validInventoryOwner(store, ownerUserId) {
  return store.users.find((candidate) => candidate.id === ownerUserId && candidate.active) ?? null;
}

function validateAccessTarget(store, accessScope, ownerUserId = '') {
  if (accessScope === 'shared') return { accessScope, ownerUserId: '', owner: null };
  if (accessScope !== 'user') throw Object.assign(new Error('使用范围必须是开放或成员自用'), { statusCode: 400 });
  const owner = validInventoryOwner(store, String(ownerUserId));
  if (!owner) throw Object.assign(new Error('请选择启用中的自用成员'), { statusCode: 400 });
  return { accessScope, ownerUserId: owner.id, owner };
}

function validateAccessSource(store, accessScope, ownerUserId = '') {
  if (accessScope === 'shared') return { accessScope, ownerUserId: '', owner: null };
  if (accessScope !== 'user') throw Object.assign(new Error('使用范围必须是开放或成员自用'), { statusCode: 400 });
  const normalizedOwnerUserId = String(ownerUserId);
  if (!normalizedOwnerUserId) throw Object.assign(new Error('自用库存缺少成员编号'), { statusCode: 400 });
  return {
    accessScope,
    ownerUserId: normalizedOwnerUserId,
    owner: store.users.find((candidate) => candidate.id === normalizedOwnerUserId) ?? null,
  };
}

function canUseInventoryBalance(user, balance) {
  return canManageInventory(user) || balance.accessScope === 'shared' || balance.ownerUserId === user.id;
}

function canRegisterInventoryUse(user, balance) {
  return balance.accessScope === 'shared' || balance.ownerUserId === user.id;
}

function canChangeInventoryAccess(user, sourceBalance, targetAccess) {
  // Assigning self-use stock to another member is an administrator-only action.
  if (user.role === 'admin') return true;
  if (sourceBalance.accessScope === 'shared') return targetAccess.accessScope === 'user' && targetAccess.ownerUserId === user.id;
  return sourceBalance.ownerUserId === user.id && targetAccess.accessScope === 'shared';
}

function inventoryTransactionSnapshot(store, unit, status, access, owner, positionCode = '') {
  return {
    operation: 'stock',
    inventoryUnitId: unit?.id ?? '',
    inventoryUnitLabel: unit ? inventoryUnitDisplayLabel(unit, positionCode) : '',
    statusId: status?.id ?? '',
    statusName: status?.name ?? '',
    accessScope: access ?? '',
    ownerUserId: owner?.id ?? '',
    ownerName: owner?.name ?? '',
    positionCode,
  };
}

function occurredAtFromInput(value) {
  const occurredAt = value ? new Date(value) : new Date();
  if (Number.isNaN(occurredAt.valueOf())) throw Object.assign(new Error('发生时间无效'), { statusCode: 400 });
  if (occurredAt.valueOf() > Date.now() + 10 * 60_000) throw Object.assign(new Error('发生时间不能晚于当前时间'), { statusCode: 400 });
  return occurredAt.toISOString();
}

function transactionGroupSnapshot(store, user) {
  const group = store.groups.find((candidate) => candidate.id === user.groupId);
  return { groupId: group?.id ?? '', groupName: group?.name ?? '' };
}

function appendInventoryEvent(store, user, payload) {
  const group = transactionGroupSnapshot(store, user);
  const event = {
    id: randomUUID(),
    materialId: payload.materialId,
    materialName: payload.materialName,
    inventoryUnitId: payload.inventoryUnitId,
    inventoryUnitLabel: payload.inventoryUnitLabel ?? '',
    quantity: payload.quantity,
    eventType: payload.eventType,
    fromStatusId: payload.fromStatusId ?? '',
    fromStatusName: payload.fromStatusName ?? '',
    toStatusId: payload.toStatusId ?? '',
    toStatusName: payload.toStatusName ?? '',
    fromAccessScope: payload.fromAccessScope ?? '',
    fromOwnerUserId: payload.fromOwnerUserId ?? '',
    fromOwnerName: payload.fromOwnerName ?? '',
    fromPositionCode: payload.fromPositionCode ?? '',
    toAccessScope: payload.toAccessScope ?? '',
    toOwnerUserId: payload.toOwnerUserId ?? '',
    toOwnerName: payload.toOwnerName ?? '',
    toPositionCode: payload.toPositionCode ?? '',
    userId: user.id,
    userName: user.name,
    ...group,
    counterparty: payload.counterparty ?? '',
    note: payload.note ?? '',
    correctionOfId: payload.correctionOfId ?? '',
    occurredAt: payload.occurredAt,
  };
  store.inventoryEvents.push(event);
  return event;
}

function aggregateUnitForMaterial(store, materialId) {
  return store.inventoryUnits.find((unit) => unit.materialId === materialId && unit.unitType === 'aggregate' && unit.active);
}

function createAggregateUnit(store, materialId) {
  const now = new Date().toISOString();
  const unit = {
    id: randomUUID(),
    materialId,
    unitType: 'aggregate',
    label: '',
    positionCode: '',
    capacity: 0,
    note: '状态化库存的总库存单元',
    active: true,
    createdAt: now,
    updatedAt: now,
  };
  store.inventoryUnits.push(unit);
  return unit;
}

function configureMaterialTracking(store, material, trackingMode, user, initialStatusId = '') {
  if (!['quantity', 'stateful', 'tracked'].includes(trackingMode)) {
    throw Object.assign(new Error('请选择有效的库存追踪模式'), { statusCode: 400 });
  }
  const previousMode = material.trackingMode ?? 'quantity';
  if (previousMode === trackingMode) return;
  const materialUnits = () => store.inventoryUnits.filter((unit) => unit.materialId === material.id);
  const removeMaterialUnits = () => {
    const unitIds = new Set(materialUnits().map((unit) => unit.id));
    store.inventoryUnitBalances = store.inventoryUnitBalances.filter((balance) => !unitIds.has(balance.inventoryUnitId));
    store.inventoryUnits = store.inventoryUnits.filter((unit) => unit.materialId !== material.id);
  };
  if (trackingMode === 'quantity') {
    if (material.quantity !== 0) throw Object.assign(new Error('当前仍有状态化库存，归还或处置后才能切回普通数量模式'), { statusCode: 409 });
    removeMaterialUnits();
    store.inventoryStatuses = store.inventoryStatuses.filter((status) => status.materialId !== material.id);
    material.trackingMode = trackingMode;
    return;
  }

  const statuses = ensureDefaultInventoryStatuses(store, material.id);
  const targetStatus = statuses.find((status) => status.id === initialStatusId && status.active)
    ?? statuses.find((status) => status.code === 'new' && status.active)
    ?? statuses.find((status) => status.active);
  if (!targetStatus) throw Object.assign(new Error('该耗材没有可用的库存状态，请先配置状态'), { statusCode: 409 });
  if (trackingMode === 'tracked' && material.quantity > 0) {
    throw Object.assign(new Error('切换为库存单元模式前，请先把当前数量导入到具体批次、盒子或位置'), { statusCode: 409 });
  }
  if (trackingMode === 'stateful' && previousMode === 'quantity') {
    const unit = createAggregateUnit(store, material.id);
    if (material.quantity > 0) {
      upsertInventoryBalance(store, { inventoryUnitId: unit.id, statusId: targetStatus.id, accessScope: 'shared', ownerUserId: '' }, material.quantity);
      appendInventoryEvent(store, user, {
        materialId: material.id,
        materialName: material.name,
        inventoryUnitId: unit.id,
        quantity: material.quantity,
        eventType: 'adjustment',
        toStatusId: targetStatus.id,
        toStatusName: targetStatus.name,
        toAccessScope: 'shared',
        note: '启用状态管理，现有库存归入初始状态',
        occurredAt: new Date().toISOString(),
      });
    }
  }
  if (trackingMode === 'tracked' && previousMode === 'stateful') {
    if (material.quantity > 0) {
      throw Object.assign(new Error('总库存单元仍有数量，请先拆分到具体库存单元'), { statusCode: 409 });
    }
    removeMaterialUnits();
  }
  if (trackingMode === 'stateful' && previousMode === 'tracked') {
    if (material.quantity > 0) throw Object.assign(new Error('具体库存单元仍有数量，清零后才能改为按状态统计'), { statusCode: 409 });
    removeMaterialUnits();
    createAggregateUnit(store, material.id);
  }
  material.trackingMode = trackingMode;
}

function normalizeUpdatedBrandIcon(value, currentValue) {
  const requested = String(value ?? '').trim();
  if (isBrandIconUrl(requested)) return currentValue;
  return normalizeBrandIcon(requested);
}

function validatedTagIds(store, value, fallback = []) {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) throw Object.assign(new Error('成员标签格式无效'), { statusCode: 400 });
  const tagIds = [...new Set(value.map((item) => String(item)))];
  if (tagIds.length > 20) throw Object.assign(new Error('每位成员最多选择 20 个标签'), { statusCode: 400 });
  const validIds = new Set(store.tags.map((tag) => tag.id));
  if (tagIds.some((tagId) => !validIds.has(tagId))) throw Object.assign(new Error('选择了不存在的成员标签'), { statusCode: 400 });
  return tagIds;
}

function inventorySnapshot(store, user, observedAtMs, activity) {
  const operationalMaterials = store.materials.filter((material) => material.active);
  const visibleMaterials = canManageInventory(user) ? store.materials : operationalMaterials;
  const { summaries: inventorySummaries, expiryAlerts } = inventoryOverview(store, visibleMaterials, observedAtMs);
  const visibleMaterialPayload = visibleMaterials.map((material) => ({
    ...material,
    availableQuantity: material.trackingMode === 'quantity' ? material.quantity : inventorySummaries.get(material.id)?.sharedUsable ?? 0,
  }));
  const effectiveTransactions = activity ? null : effectiveStockTransactions(store.transactions);
  const alertPreferences = store.settings.alertPreferences ?? defaultSettings.alertPreferences;
  const inventory = {
    settings: { ...publicSettings(store.settings), alertPreferences },
    groups: [...store.groups].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name, 'zh-CN')),
    directory: store.users.filter((candidate) => candidate.active).map(directoryUser).sort(compareUsersByName),
    materials: [...visibleMaterialPayload].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    materialStats: activity ? activity.materialStats(visibleMaterials) : materialTransactionStats(visibleMaterials, effectiveTransactions),
    inventorySummaries: [...inventorySummaries.values()],
    expiryAlerts,
  };
  return { inventory, operationalMaterials, effectiveTransactions };
}

function formatBootstrap(store, user, observedAtMs, activity) {
  const { inventory, operationalMaterials, effectiveTransactions } = inventorySnapshot(store, user, observedAtMs, activity);
  const { materials, expiryAlerts, settings: { alertPreferences } } = inventory;
  const destinations = recentDestinations(user.id);
  if (!activity) for (const record of effectiveTransactions) destinations.add(record);
  const { trend, stats: monthlyStats } = activity?.monthly ?? monthlyActivity(effectiveTransactions, observedAtMs);
  const allRecords = canViewAllTransactions(user);
  const visible = (record) => allRecords || record.userId === user.id;
  const transactions = store.transactions.filter(visible);
  if (!activity) transactions.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.id.localeCompare(a.id));
  const transactionTotal = activity?.transactionTotal ?? transactions.length;
  const { lowStock, dashboard } = stockAlertSummary(materials, expiryAlerts, alertPreferences);
  return {
    version: appVersion,
    build: currentBuildInfo(),
    user: publicUser(user),
    ...inventory,
    tags: [...store.tags].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN-u-co-pinyin')),
    members: canManageMembers(user) ? managedAccounts(store, user) : [],
    transactions: transactions.slice(0, bootstrapTransactionLimit),
    transactionTotal,
    recentDestinations: user.role === 'viewer' ? [] : activity?.recentDestinations ?? destinations.result(),
    recentlyUsedMaterialIds: activity?.recentlyUsedMaterialIds ?? recentlyUsedMaterialIds(operationalMaterials, effectiveTransactions, store.inventoryEvents, user.id),
    stats: {
      items: operationalMaterials.length,
      categories: new Set(operationalMaterials.map((material) => material.category)).size,
      lowStock,
      warningCount: dashboard.total,
      expiry: expiryAlerts.length,
      normalStock: operationalMaterials.length - lowStock,
      dashboard,
      ...monthlyStats,
    },
    trend,
  };
}

function recordExportMatches(item, source, filter = {}) {
  if (filter.warehouseId && (item.warehouseId ?? '~') !== filter.warehouseId) return false;
  if (filter.userId && item.userId !== filter.userId) return false;
  if (filter.from && item.occurredAt < filter.from) return false;
  if (filter.to && item.occurredAt > filter.to) return false;
  if (source === 'transaction') {
    if (filter.type !== 'all' && filter.type !== item.type) return false;
  } else if (filter.type !== 'all') {
    const isUse = ['use', 'use_correction'].includes(item.eventType);
    if ((filter.type === 'use' && !isUse) || (filter.type === 'inventory_event' && isUse) || !['use', 'inventory_event'].includes(filter.type)) return false;
  }
  if (filter.query) {
    const searchable = source === 'transaction'
      ? [item.materialName, item.inventoryUnitLabel, item.positionCode, item.statusName, item.ownerName, item.userName, item.groupName, item.counterparty, item.note]
      : [item.materialName, item.inventoryUnitLabel, item.fromPositionCode, item.toPositionCode, item.fromStatusName, item.toStatusName, item.fromOwnerName, item.toOwnerName, item.userName, item.groupName, item.counterparty, item.note, item.fromAccessScope === 'shared' ? '开放使用' : item.fromAccessScope === 'user' ? '成员自用' : '', item.toAccessScope === 'shared' ? '开放使用' : item.toAccessScope === 'user' ? '成员自用' : ''];
    if (!searchable.join(' ').toLocaleLowerCase('zh-CN').includes(filter.query.toLocaleLowerCase('zh-CN'))) return false;
  }
  return true;
}

function formatExportSnapshot(store, user, exportedAt, recordFilter = {}) {
  // Export snapshots are read directly from SQLite and bypass the request
  // store normalizer; normalize once so legacy or hand-edited expiry values
  // cannot make the export path fail while regular API reads remain resilient.
  normalizeStore(store);
  const parsedExportedAt = Date.parse(exportedAt);
  const observedAtMs = Number.isFinite(parsedExportedAt) ? parsedExportedAt : Date.now();
  const { inventory } = inventorySnapshot(store, user, observedAtMs);
  const visibleMaterialIds = new Set(inventory.materials.map((material) => material.id));
  const units = store.inventoryUnits.filter((unit) => visibleMaterialIds.has(unit.materialId));
  const inventoryUnits = inventoryUnitPayloads(store, units, observedAtMs)
    .sort((left, right) => left.displayLabel.localeCompare(right.displayLabel, 'zh-CN', { numeric: true }));
  const filter = { ...recordFilter, userId: canViewAllTransactions(user) ? recordFilter.userId : user.id };
  const transactions = [...store.transactions]
    .filter((record) => recordExportMatches(record, 'transaction', filter))
    .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id));
  const inventoryEvents = [...store.inventoryEvents]
    .filter((event) => recordExportMatches(event, 'event', filter))
    .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id));
  return {
    exportedAt,
    ...inventory,
    inventoryUnits,
    transactions,
    total: transactions.length,
    inventoryEvents,
    eventTotal: inventoryEvents.length,
  };
}

function quantityBalance(material, type, quantity, { unit, insufficient } = {}) {
  const plan = planQuantityMovement(material, type, quantity, unit);
  if (plan.ok) return plan.balance;
  const messages = {
    unit: '耗材单位与原登记不一致，不能自动更正，请核对实物和单位。',
    insufficient: insufficient ?? `${material.name} 库存不足，当前仅 ${material.quantity} ${material.unit}`,
    precision: '库存余额无法精确记录，请检查数量和小数位数。',
    invalid: '请填写有效的出入库数量。',
  };
  throw Object.assign(new Error(messages[plan.reason]), { statusCode: plan.reason === 'invalid' ? 400 : 409 });
}

function registrationError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function catalogDetails(input, current) {
  const details = planMaterialDetails(input, current);
  if (details.error) throw registrationError(details.conflict ? 409 : 400, details.error);
  return details.fields;
}

async function registerQuantity(view, user, input) {
  const plan = await executeQuantityRegistration({ input, user, repository: quantityRepository(view, writeStore),
    now: new Date(), createId: randomUUID });
  if (!plan.ok) throw registrationError({ invalid: 400, not_found: 404, conflict: 409 }[plan.reason], plan.error);
  const { material, transaction, createdMaterial } = plan;
  return { transaction, material, createdMaterial };
}

async function registerInventoryUnit(store, user, unitId, input, { receiptOnly = false } = {}) {
  const unit = store.inventoryUnits.find((candidate) => candidate.id === unitId);
  if (!unit) throw registrationError(404, '库存单元不存在');
  const material = store.materials.find((candidate) => candidate.id === unit.materialId);
  if (!material) throw registrationError(404, '库存单元对应的耗材不存在');
  if (input.unit !== undefined && (typeof input.unit !== 'string' || input.unit.trim() !== material.unit)) {
    throw registrationError(409, '耗材单位已变更，请刷新后再登记');
  }
  if (!material.active) throw registrationError(409, '耗材已归档，请先恢复耗材档案');
  if (!unit.active) throw registrationError(409, '该库存单元已归档，请先恢复后再登记');
  const operation = ['in', 'use', 'out', 'state_change', 'access_change', 'position_change', 'dispose'].includes(input.operation) ? input.operation : null;
  const quantity = Number(input.quantity);
  if (!operation || !Number.isFinite(quantity) || quantity <= 0) throw registrationError(400, '库存单元操作或数量无效');
  const statuses = statusesForMaterial(store, material.id);
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const isInbound = operation === 'in';
  const occurredAt = occurredAtFromInput(input.occurredAt);
  const note = String(input.note ?? '').trim();
  const counterparty = String(input.counterparty ?? '').trim();
  if (note.length > 500) throw registrationError(400, '备注不能超过 500 个字符');
  if (counterparty.length > 120) throw registrationError(400, '来源或去向不能超过 120 个字符');
  let fromStatus = null;
  let fromAccess = null;
  let fromPositionCode = '';
  let sourceBalance = null;
  let targetStatus = null;
  let targetAccess = null;
  let targetPositionCode = '';

  const balances = [];
  function changeBalance(identity, delta) {
    const quantity = upsertInventoryBalance(store, identity, delta);
    balances.push({ ...identity, quantity });
  }

  if (isInbound) {
    const expiry = inventoryExpiryInfo(unit.expiryDate, Date.now(), material.expiryWarningDays);
    if (expiry.status === 'expired') {
      throw registrationError(409, `库存单元“${inventoryUnitDisplayLabel(unit)}”已于 ${expiry.expiryDate} 过期，不能继续入库；请新建批次并填写新的有效期`);
    }
    targetStatus = statusById.get(String(input.toStatusId ?? input.statusId ?? ''));
    if (!targetStatus) throw registrationError(400, '请选择有效的入库状态');
    targetAccess = validateAccessTarget(store, input.toAccessScope === 'user' || input.accessScope === 'user' ? 'user' : 'shared', input.toOwnerUserId ?? input.ownerUserId);
    targetPositionCode = normalizedPositionCode(input.toPositionCode ?? input.positionCode);
    if (user.role !== 'admin' && targetAccess.accessScope === 'user' && targetAccess.ownerUserId !== user.id) throw registrationError(403, '只有系统管理员可以把自用库存登记给其他成员');
    if (!canManageInventory(user) && targetStatus.terminal) throw registrationError(403, '不可用状态只能由库存管理员直接入库');
    assertUnitCapacity(store, unit, quantity);
    const targetIdentity = {
      inventoryUnitId: unit.id,
      statusId: targetStatus.id,
      accessScope: targetAccess.accessScope,
      ownerUserId: targetAccess.ownerUserId,
      positionCode: targetPositionCode,
    };
    assertPositionBalance(store, targetIdentity, quantity);
    changeBalance(targetIdentity, quantity);
  } else {
    fromStatus = statusById.get(String(input.fromStatusId ?? ''));
    if (!fromStatus) throw registrationError(400, '请选择有效的原状态');
    fromAccess = validateAccessSource(store, input.fromAccessScope === 'user' ? 'user' : 'shared', input.fromOwnerUserId);
    fromPositionCode = normalizedPositionCode(input.fromPositionCode);
    const fromIdentity = {
      inventoryUnitId: unit.id,
      statusId: fromStatus.id,
      accessScope: fromAccess.accessScope,
      ownerUserId: fromAccess.ownerUserId,
      positionCode: fromPositionCode,
    };
    sourceBalance = store.inventoryUnitBalances.find((balance) => balanceIdentity(balance) === balanceIdentity(fromIdentity));
    if (!sourceBalance || sourceBalance.quantity < quantity) throw registrationError(409, `该明细只有 ${sourceBalance?.quantity ?? 0} ${material.unit}`);
    const expiry = inventoryExpiryInfo(unit.expiryDate, Date.now(), material.expiryWarningDays);
    if (['use', 'out'].includes(operation) && expiry.status === 'expired') {
      throw registrationError(409, `库存单元“${inventoryUnitDisplayLabel(unit, fromPositionCode)}”已于 ${expiry.expiryDate} 过期，不能继续使用或出库；请先登记处置或选择其他批次`);
    }
    if (fromPositionCode && (sourceBalance.quantity !== 1 || quantity !== 1)) {
      throw registrationError(409, '按位置追踪的库存必须是一件且整条登记；旧数据异常请联系系统管理员处理');
    }
    const firstUseStatus = operation === 'use' && fromStatus.code === 'new'
      ? statuses.find((status) => status.code === 'active' && status.active && status.usable && !status.terminal)
        ?? statuses.find((status) => status.id !== fromStatus.id && status.active && status.usable && !status.terminal)
      : null;
    if (operation === 'use' && fromStatus.code === 'new' && !firstUseStatus) {
      throw registrationError(409, '全新库存首次使用后必须进入另一个可用状态，请先启用或新增“已启用”状态');
    }
    targetStatus = operation === 'state_change' ? statusById.get(String(input.toStatusId ?? '')) : firstUseStatus ?? fromStatus;
    if (!targetStatus) throw registrationError(400, '请选择有效的新状态');
    targetAccess = operation === 'access_change'
      ? validateAccessTarget(store, input.toAccessScope === 'user' ? 'user' : 'shared', input.toOwnerUserId)
      : fromAccess;
    targetPositionCode = normalizedPositionCode(input.toPositionCode ?? fromPositionCode);
    const requiresContainerPosition = unit.unitType === 'container' && !fromPositionCode
      && ['use', 'state_change', 'access_change', 'position_change'].includes(operation);
    if (requiresContainerPosition) {
      if (!targetPositionCode) throw registrationError(400, '操作盒内单件时必须填写唯一位置或单件编号，例如 2-2');
      if (quantity !== 1) throw registrationError(400, '操作盒内具体位置时数量必须为 1');
    }
    if (fromPositionCode && operation !== 'position_change' && targetPositionCode !== fromPositionCode) {
      throw registrationError(400, '当前操作不能同时调整格位，请单独选择“调整格位”');
    }

    if (operation === 'access_change') {
      if (!canChangeInventoryAccess(user, sourceBalance, targetAccess)) throw registrationError(403, '普通成员只能把开放库存设为本人自用，或把本人自用库存重新开放');
    } else if (operation === 'use' && !canRegisterInventoryUse(user, sourceBalance)) {
      throw registrationError(403, '该库存明细属于其他成员自用，只有自用人可以登记使用');
    } else if (!canUseInventoryBalance(user, sourceBalance)) {
      throw registrationError(403, '该库存明细属于其他成员自用，不能登记');
    }
    if (['use', 'out'].includes(operation) && !fromStatus.usable) throw registrationError(409, '不可用库存不能登记使用，请选择处置或由管理员修正状态');
    if (operation === 'dispose' && fromStatus.usable && !canManageInventory(user)) throw registrationError(409, '请先将状态改为不可用，再登记处置');
    if (fromStatus.terminal && !canManageInventory(user) && operation !== 'dispose') throw registrationError(403, '不可用状态只能由库存管理员修正或由成员处置');
    if (['state_change', 'access_change', 'position_change'].includes(operation)
      && targetStatus.id === fromStatus.id
      && targetAccess.accessScope === fromAccess.accessScope
      && targetAccess.ownerUserId === fromAccess.ownerUserId
      && targetPositionCode === fromPositionCode) {
      throw registrationError(400, '状态、使用范围或位置没有变化');
    }

    const targetIdentity = {
      inventoryUnitId: unit.id,
      statusId: targetStatus.id,
      accessScope: targetAccess.accessScope,
      ownerUserId: targetAccess.ownerUserId,
      positionCode: targetPositionCode,
    };
    const movesBalance = ['state_change', 'access_change', 'position_change'].includes(operation)
      || (operation === 'use' && balanceIdentity(targetIdentity) !== balanceIdentity(fromIdentity));
    if (movesBalance) {
      assertPositionBalance(store, targetIdentity, quantity, { ignoreIdentity: fromIdentity });
    }

    if (operation !== 'use' || movesBalance) changeBalance(fromIdentity, -quantity);
    if (movesBalance) changeBalance(targetIdentity, quantity);
  }

  let transaction = null;
  if (operation === 'out' || operation === 'in' || operation === 'dispose') {
    const group = transactionGroupSnapshot(store, user);
    const snapshotStatus = isInbound ? targetStatus : fromStatus;
    const snapshotAccess = isInbound ? targetAccess : fromAccess;
    const snapshotPositionCode = isInbound ? targetPositionCode : fromPositionCode;
    transaction = {
      id: randomUUID(), type: isInbound ? 'in' : 'out', materialId: material.id, materialName: material.name, quantity, unit: material.unit,
      userId: user.id, userName: user.name, ...group, sourceType: 'manual', counterparty, note, occurredAt,
      ...inventoryTransactionSnapshot(store, unit, snapshotStatus, snapshotAccess.accessScope, snapshotAccess.owner, snapshotPositionCode),
      operation: operation === 'dispose' ? 'dispose' : 'stock',
    };
    store.transactions.push(transaction);
  }
  let inventoryEvent = null;
  if (['use', 'state_change', 'access_change', 'position_change', 'dispose'].includes(operation)) {
    inventoryEvent = appendInventoryEvent(store, user, {
      materialId: material.id, materialName: material.name, inventoryUnitId: unit.id, inventoryUnitLabel: inventoryUnitDisplayLabel(unit, operation === 'dispose' ? fromPositionCode : targetPositionCode || fromPositionCode), quantity,
      eventType: operation === 'position_change' ? 'transfer' : operation,
      fromStatusId: fromStatus.id, fromStatusName: fromStatus.name,
      toStatusId: operation === 'dispose' ? '' : targetStatus.id, toStatusName: operation === 'dispose' ? '' : targetStatus.name,
      fromAccessScope: fromAccess.accessScope, fromOwnerUserId: fromAccess.ownerUserId, fromOwnerName: fromAccess.owner?.name ?? '',
      fromPositionCode,
      toAccessScope: operation === 'dispose' ? '' : targetAccess.accessScope,
      toOwnerUserId: operation === 'dispose' ? '' : targetAccess.ownerUserId,
      toOwnerName: operation === 'dispose' ? '' : targetAccess.owner?.name ?? '',
      toPositionCode: operation === 'dispose' ? '' : targetPositionCode,
      counterparty, note, occurredAt,
    });
  }
  unit.updatedAt = new Date().toISOString();
  const summary = refreshTrackedMaterialQuantity(store, material);
  await writeStore({ operation: 'unitMovement', unit, material, balances, transaction, inventoryEvent });
  if (receiptOnly) return { transaction, inventoryEvent };
  return { unit: inventoryUnitPayload(store, unit), material, transaction, inventoryEvent, summary };
}

const { createWarehouseLineWriter, registerWarehouseWorkbench } = createWarehouseRegistration({
  registerQuantity, registerInventoryUnit,
});

function warehouseCorrections(view, head, operation, review) {
  const ids = JSON.parse(head.localTransactionIds);
  const lines = operation.batch?.lines ?? [{ id: operation.registration.id, quantity: operation.registration.input.quantity }];
  const type = operation.batch?.type ?? operation.registration.input.type;
  let index = 0;
  return lines.map((line) => {
    const original = view.readTransaction(ids[index++]);
    const material = view.readMaterial(line.id);
    const quantity = addQuantity(line.quantity, -(review.quantity ?? 0));
    if (quantity === null) throw Object.assign(new Error('调减差额无法精确记录，请检查数量和小数位数。'), { statusCode: 409 });
    if (!original || original.materialId !== line.id || original.type !== type || original.quantity !== line.quantity
      || original.inventoryUnitId || view.hasTransactionCorrection(original.id) || !material?.active
      || material.trackingMode !== 'quantity') {
      throw Object.assign(new Error('本机原单或耗材状态已变化，请检查本机库存记录。'), { statusCode: 409 });
    }
    const correctedQuantity = quantityBalance(material, type === 'out' ? 'in' : 'out', quantity, {
      unit: original.unit, insufficient: '后续登记已占用这笔入库量。请先核对实物，在服务器处理冲突原因后重试原单。',
    });
    return { original, material: { ...material, quantity: correctedQuantity }, quantity };
  });
}

async function acknowledgeWarehouse(view, head, operation, receipt) {
  if (receipt.state === 'applied' && receipt.review) {
    const review = receipt.review;
    const { localGroup } = JSON.parse(head.review);
    const occurredAt = new Date().toISOString();
    for (const { original, material, quantity } of warehouseCorrections(view, head, operation, review)) {
      material.updatedAt = occurredAt;
      const transaction = {
        ...original, id: randomUUID(), type: original.type === 'out' ? 'in' : 'out', quantity,
        occurredAt, userId: review.reviewerId, userName: review.reviewerName,
        groupId: localGroup?.id ?? '', groupName: localGroup?.name ?? '',
        counterparty: review.action === 'void' ? '作废仓库登记' : '调减仓库登记',
        note: review.note, correctionOfId: original.id,
      };
      await writeStore({ operation: 'quantityTransaction', material, transaction, createdMaterial: false });
    }
  }
  view.warehouseSync.acknowledge(head.operationId, receipt);
  view.warehouseSync.markSyncSuccess(new Date().toISOString());
}

async function registerAndQueueWorkbench(request, response, view, user, kind, id, input) {
  const requestId = warehouseRegistrationRequestId(request.headers['x-request-id']);
  const registration = normalizeWarehouseRegistration({ kind, id, input });
  const requestedTime = input.occurredAt ? occurredAtFromInput(input.occurredAt) : null;
  const warehouseId = scopedReceiver ? input.warehouseId : undefined;
  const changes = scopedReceiver && hasMaterialDetails(input)
    ? { storageLocation: input.storageLocation, materialNote: input.materialNote, expectedDetails: input.expectedDetails } : undefined;
  const hash = createHash('sha256').update(JSON.stringify({ registration, requestedTime, warehouseId, changes })).digest('hex');
  const previous = view.findWarehouseReceipt(user.id, requestId);
  if (previous) {
    if (previous.input_hash !== hash) return sendJson(response, 409, { error: '此登记编号已用于不同的内容，请重新打开表单。' });
    return sendJson(response, 200, JSON.parse(previous.result));
  }
  const occurredAt = requestedTime ?? new Date().toISOString();
  if (scopedReceiver) {
    const plan = await executeWarehouseQuantityRegistration({
      warehouseId, repository: view, user, now: new Date(), createId: randomUUID,
      input: { ...registration.input, materialId: registration.id, occurredAt },
    });
    if (!plan.ok) throw registrationError({ invalid: 400, not_found: 404, conflict: 409 }[plan.reason], plan.error);
    if (changes) {
      const location = view.materialWarehouses(id).find(row => row.id === warehouseId)?.storageLocation;
      const details = catalogDetails(changes, { storageLocation: location, materialNote: view.readMaterial(id).materialNote });
      view.updateWarehouseDetails(warehouseId, id, details);
    }
    const result = { transaction: plan.transaction, balance: plan.balance };
    view.saveWarehouseReceipt(user.id, requestId, hash, JSON.stringify(result));
    return sendJson(response, 201, result);
  }
  const actor = { ...user, role: 'member', isOwner: false };
  const { payload, recordId } = await registerWarehouseWorkbench(view, actor, registration, occurredAt);
  queueWarehouseRegistration(view, warehouseSyncConfig, user, registration, occurredAt, recordId);
  const queuedReceipt = { ...payload, syncQueued: true };
  view.saveWarehouseReceipt(user.id, requestId, hash, JSON.stringify(queuedReceipt));
  return sendJson(response, kind === 'quantity' ? 201 : 200, queuedReceipt);
}

const deviceKey = warehouseBadgeKey(dataDir);
const preparedLogins = new WeakMap();

async function prepareTerminalLogin(request, path, input) {
  const config = warehouseSyncConfig;
  const kiosk = path === '/api/warehouse/identify';
  if (config?.mode !== 'terminal' || (!kiosk && path !== '/api/login') || (kiosk && typeof input?.code === 'string')) return;
  const username = typeof input?.username === 'string' ? input.username.trim() : '';
  const view = storage.readView;
  const local = view.readActiveUserByUsername(username);
  // Device maintenance is independent of a team account. Never forward its password.
  const maintenance = local?.isOwner && (view.warehouseSync.isLocalSetupOwner(local.id) || !view.warehouseSync.settings());
  if (!kiosk && maintenance) return;
  const attempt = loginAttemptState(request, username, kiosk ? 'warehouse' : '');
  if (attempt.limited) throw Object.assign(new Error('尝试次数过多，请稍后再试。'), { statusCode: 429 });
  if (kiosk && maintenance && typeof input.password === 'string' && input.password.length <= 128
      && verifyPassword(input.password, local)) return;
  const authenticate = () => prepareMemberLogin(config, view.warehouseSync, input, deviceKey, !kiosk);
  let result = await authenticate();
  // A first directory refresh can finish while the password check is in flight.
  if (result.grant && result.epoch !== view.warehouseSync.accessEpoch() && config === warehouseSyncConfig) {
    result = await authenticate();
  }
  preparedLogins.set(request, { result, config });
}

function passwordUser(view, request, username, password, kiosk = false) {
  if (warehouseSyncConfig?.mode === 'terminal') {
    const pending = preparedLogins.get(request);
    if (pending?.config === warehouseSyncConfig) return acceptMemberLogin(view, pending.result);
    const owner = view.readActiveUserByUsername(username);
    if (kiosk || !owner?.isOwner || (!view.warehouseSync.isLocalSetupOwner(owner.id) && view.warehouseSync.settings())) return null;
  }
  const user = view.readActiveUserByUsername(username);
  return user && verifyPassword(password, user) ? user : null;
}

const warehouseTerminal = createWarehouseTerminal({
  sendJson, readJsonBody, getSession, canManageUser,
  readBadgeKey: deviceKey,
  paired: () => warehouseSyncConfig?.mode === 'terminal',
  labCodes: () => Boolean(scopedReceiver || warehouseSyncConfig),
  checkCardAttempt(request) {
    const attempt = loginAttemptState(request, '', 'warehouse-card');
    if (attempt.limited) throw Object.assign(new Error('刷卡尝试次数过多，请稍后重试或使用账号密码。'), { statusCode: 429 });
    return (valid) => {
      if (valid) loginProtection.resetAccount(attempt);
      else loginProtection.recordFailure(attempt);
    };
  },
  checkPassword(view, request, input) {
    const username = typeof input?.username === 'string' ? input.username.trim() : '';
    const password = typeof input?.password === 'string' ? input.password : '';
    const attempt = loginAttemptState(request, username, 'warehouse');
    if (attempt.limited) throw Object.assign(new Error('尝试次数过多，请稍后再试。'), { statusCode: 429 });
    const user = username.length <= 120 && password && password.length <= 128 && passwordUser(view, request, username, password, true);
    if (!user) {
      loginProtection.recordFailure(attempt);
      return null;
    }
    loginProtection.resetAccount(attempt);
    return user;
  },
  createLineWriter: createWarehouseLineWriter,
  enqueueSync: (view, user, batch, occurredAt, transactionIds) => queueWarehouseOperation(view, warehouseSyncConfig, user, batch, occurredAt, transactionIds),
  syncOverview: (view) => warehouseSyncOverview(view, warehouseSyncConfig, warehouseScheduler.snapshot()),
  audit: (request, actor, target, action) => appendAuditLog(request, actor, {
    action: `warehouse.${action}`,
    targetType: 'user', targetId: target.id, targetName: target.name,
    summary: { badge_create: '生成仓库个人码', badge_replace: '更换仓库个人码', badge_revoke: '停用仓库个人码', card_bind: '绑定仓库登记卡', card_unbind: '解绑仓库登记卡' }[action],
  }),
});

function warehouseLocalRequest(request) {
  return !trustProxy && !sharedPostgresRuntime && request.socket.remoteAddress === '127.0.0.1'
    && new Set([`127.0.0.1:${port}`, `localhost:${port}`]).has(request.headers.host)
    && !Object.keys(request.headers).some((name) => name === 'forwarded' || name.startsWith('x-forwarded-'));
}

function canEnterWarehouse(request) {
  return warehouseEnabled && warehouseLocalRequest(request)
    && !(workspaceSlot === 'connected' && !warehouseSyncConfig)
    && process.env.OPENLABSTOCK_SWITCH_BLOCKED !== '1';
}

function warehouseSettingsMode(request, user) {
  if (!user?.isOwner || sharedPostgresRuntime || fineOAuthEnabled) return null;
  if (portableMode || warehouseEnabled || warehouseSyncConfig?.mode === 'terminal') {
    return warehouseLocalRequest(request) ? 'terminal' : null;
  }
  return 'receiver';
}

let migrationGrant;
const pairingReview = createPairingReview();
// The two-owner merge is opt-in until the interactive flow and device trials pass.
const mergePilot = () => process.env.OPENLABSTOCK_MERGE_PILOT === '1' && !sharedPostgresRuntime && !fineOAuthEnabled;
const mergeTransport = createMergeTransport({ mutations, getStorage: () => storage,
  getConfig: () => warehouseSyncConfig, backupDir, review: pairingReview });
const canMigrate = sync => sync.canInitialize() && !sync.migrationReceipt();
function acceptsMigration(request, sync) {
  return migrationGrant && migrationGrant.expires > Date.now()
    && migrationGrant.ticket === request.headers['x-migration-ticket']
    && migrationGrant.config === warehouseSyncConfig && sync.ownerId() === migrationGrant.ownerId
    && canMigrate(sync);
}

async function readMigration(request) {
  const encoding = request.headers['content-encoding'];
  if (encoding && encoding !== migrationEncoding && encoding !== 'identity') {
    throw Object.assign(new Error('不支持此迁入格式。'), { statusCode: 415 });
  }
  return validateMigration(encoding === migrationEncoding
    ? await decodeMigration(await readBinaryBody(request, migrationMaxBytes))
    : await readJsonBody(request));
}

async function receiveMigration(request, response) {
  authorizeWarehouseUpload(warehouseSyncConfig, request.headers.authorization);
  if (!acceptsMigration(request, storage.readView.warehouseSync)) {
    return sendJson(response, 409, { error: '迁入授权已失效或服务器已有数据。' });
  }
  const snapshot = await readMigration(request);
  const check = sync => {
    if (!acceptsMigration(request, sync)) throw Object.assign(new Error('请重新核对迁入授权。'), { statusCode: 409 });
  };
  await enqueueMutation(() => {
    check(storage.readView.warehouseSync);
    return backupForSync(storage, backupDir);
  });
  await withStorageMutation(async write => {
    check(write.warehouseSync);
    const owner = write.readActiveUser(migrationGrant.ownerId);
    write.warehouseSync.importMigration(snapshot, owner.id);
    await appendAuditLog(request, owner, { action: 'warehouse.migrate', targetType: 'warehouse_sync',
      targetId: warehouseSyncConfig.deviceId, summary: '首次迁入登记机库存及流水',
      after: { digest: snapshot.digest, transactions: snapshot.history.transactions.length } });
  }, () => { migrationGrant = undefined; });
  return sendJson(response, 200, { digest: snapshot.digest }, { 'Cache-Control': 'no-store' });
}

async function handleWarehouseSettings(request, response) {
  const view = storage.readView;
  const session = getSession(request);
  const actor = session && view.readActiveUser(session.userId);
  const mode = warehouseSettingsMode(request, actor);
  if (!mode) return sendJson(response, 403, { error: '请使用系统管理员账号打开仓库同步设置。' });
  const headers = { 'Cache-Control': 'no-store' };
  const requireCurrentOwner = (write) => {
    const freshSession = getSession(request);
    const freshActor = freshSession && write.readActiveUser(freshSession.userId);
    if (freshActor?.id !== actor.id || warehouseSettingsMode(request, freshActor) !== mode) {
      throw Object.assign(new Error('请重新以系统管理员身份登录。'), { statusCode: 403 });
    }
  };
  const workspaceInfo = () => {
    if (!workspace || mode !== 'terminal') return null;
    const state = workspace.status();
    if (state.active !== workspaceSlot || !state.hasSecondary) return null;
    return { ...state, blocked: Boolean(view.warehouseSync.head()), cancelled: process.env.OPENLABSTOCK_SWITCH_BLOCKED === '1' };
  };
  const sessionToken = parseCookies(request.headers.cookie)[sessionCookieName];
  if (scopedReceiver) {
    if (!view.hasWarehouseBalances()) {
      if (request.method === 'GET') return sendJson(response, 200, {
        mode, scoped: true, allocationRequired: true, materials: allocationCatalog(view),
      }, headers);
      if (request.method !== 'POST' || !allowsStateChange(request)) return sendJson(response, 403, { error: '请从当前站点确认分仓。' });
      const { action, warehouses, confirmation } = await readJsonBody(request);
      if (action === 'preview-allocation') return sendJson(response, 200, planWarehouseAllocation(view, warehouses), headers);
      if (action !== 'confirm-allocation' || !confirmation) return sendJson(response, 409, { error: '请先预览分仓结果。' });
      const check = current => {
        requireCurrentOwner(current);
        const plan = planWarehouseAllocation(current, warehouses);
        if (plan.digest !== confirmation) throw Object.assign(new Error('库存或分仓方案已变化，请重新预览。'), { statusCode: 409 });
        return plan;
      };
      const result = await mutations.withExclusiveWriter(async transaction => {
        check(storage.readView);
        await backupForSync(storage, backupDir);
        return transaction(async write => {
          const plan = check(write);
          write.initializeWarehouseBalances(plan.warehouses);
          await appendAuditLog(request, actor, { action: 'warehouse.allocate', targetType: 'warehouse_sync',
            targetId: plan.digest, summary: '首次分配仓库库存', after: { warehouses: plan.warehouses.length, materials: plan.materialCount } });
          return { allocated: true, materialCount: plan.materialCount };
        });
      });
      return sendJson(response, 200, result, headers);
    }
    if (request.method === 'GET') return sendJson(response, 200, {
      mode, scoped: true, inventoryUnitSync: false, devices: listWarehouseDevices(view, actor.id),
      warehouses: view.listAllocatedWarehouses(), warehouseNames: view.warehouseNames(),
    }, headers);
    if (request.method !== 'POST') return sendJson(response, 405, { error: '请求方法不支持' });
    if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
    const input = await readJsonBody(request);
    const result = await withStorageMutation(write => {
      requireCurrentOwner(write);
      if (input.action === 'confirm-allocation') throw Object.assign(new Error('已完成分仓，请刷新设置。'), { statusCode: 409 });
      if (input.action === 'pair-device') {
        const origin = publicRequestOrigin(request);
        if (!origin.startsWith('https://') && !origin.startsWith('http://127.0.0.1:')) {
          throw Object.assign(new Error('请从登记机可访问的 HTTPS 地址打开设置。'), { statusCode: 400 });
        }
        return { code: pairWarehouseDevice(write, actor.id, input, origin) };
      }
      if (input.action === 'disable-device' && input.confirmation === input.deviceId) {
        return { devices: disableWarehouseDevice(write, actor.id, input.deviceId) };
      }
      throw Object.assign(new Error('请选择登记机并确认操作。'), { statusCode: 400 });
    });
    return sendJson(response, 200, result, headers);
  }
  if (request.method === 'GET') {
    const config = warehouseSyncConfig;
    const workspaceState = workspaceInfo();
    return sendJson(response, 200, {
      mode, configured: config?.mode === mode,
      workspace: workspaceState,
      ...(mergePilot() ? { mergePilot: true, ...(mode === 'terminal'
        ? { pendingMerge: view.warehouseSync.pendingMerge()?.digest ?? null,
          proposal: !config && !view.warehouseSync.pendingMerge() ? mergeTransport.proposal(sessionToken) : null } : {}) } : {}),
      ...(mode === 'terminal' && !config && view.equipment.list('', false, 0).length ? { localEquipment: true } : {}),
      canInitialize: mode === 'terminal' && !config && !workspaceState?.next
        && !(workspaceSlot === 'local' && workspaceState?.hasSecondary) && view.warehouseSync.canInitialize(),
      origin: config?.destination ? new URL(config.destination).origin : null,
      ...(mode === 'receiver' ? { inventoryUnitSync: true, canMigrate: canMigrate(view.warehouseSync) } : {}),
      ...warehouseSyncOverview(view, config, warehouseScheduler.snapshot()),
    }, headers);
  }
  if (request.method !== 'POST') return sendJson(response, 405, { error: '请求方法不支持' });
  if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
  const input = await readJsonBody(request);
  const { action, code, origin, next, confirmation } = input;
  const requirePairingOwner = write => {
    requireCurrentOwner(write);
    const state = mode === 'terminal' && workspace?.status();
    if (state && (state.active !== workspaceSlot || state.next || (workspaceSlot === 'local' && state.hasSecondary))) {
      throw Object.assign(new Error('请先核对旧版数据。'), { statusCode: 409 });
    }
  };
  function pairing(config, remote, receipt, pairingMode = 'merge') {
    const { baseline, revision, reviewVersion, inventoryUnitSync, mixedBatchSync } = remote;
    const setupOwner = pairingMode === 'download' || (pairingMode === 'merge'
      && !baseline.members.some(member => member.id === actor.id));
    const initialPassword = setupOwner ? hashPassword(randomBytes(32).toString('hex')) : null;
    return {
      async install(write) {
        requirePairingOwner(write);
        if (warehouseSyncConfig) throw Object.assign(new Error('此电脑已连接服务器。'), { statusCode: 409 });
        bindWarehouseSync(write, config);
        write.warehouseSync.initialize(revision, baseline, setupOwner ? actor.id : null, initialPassword, pairingMode, remote.materialLabels);
        write.warehouseSync.saveBadgeDirectory(remote.memberBadges ?? {});
        if (remote.memberProfiles) write.warehouseSync.saveMemberProfiles(config, publicProfiles(remote.memberProfiles));
        write.warehouseSync.saveSettings(config);
        write.warehouseSync.saveCapabilities({ reviewVersion, mixedBatchSync, inventoryUnitSync: readInventoryUnitSync(inventoryUnitSync) });
        write.warehouseSync.markSyncSuccess(new Date().toISOString());
        await appendAuditLog(request, actor, { action: 'warehouse.sync_pair', targetType: 'warehouse_sync',
          targetId: config.deviceId, summary: receipt ? '合并后接续服务器库存' : '连接登记机与中心库存',
          ...(receipt ? { after: receipt } : {}) });
      },
      activate() {
        pairingReview.clear();
        warehouseSyncConfig = config;
      },
    };
  }
  if (mergePilot() && typeof action === 'string' && action.startsWith('merge-')) {
    const result = await mergeTransport.settings(mode, input, sessionToken, requirePairingOwner, pairing);
    return sendJson(response, 200, result, headers);
  }
  if (mode === 'terminal' && ['workspace', 'pair', 'migrate'].includes(action) && view.warehouseSync.pendingMerge()) {
    return sendJson(response, 409, { error: '请先核对上次合并的回执。' });
  }
  if (mode === 'terminal' && ['review-page', 'review-estimate'].includes(action) && !warehouseSyncConfig) {
    requireCurrentOwner(view);
    const read = action === 'review-page' ? pairingReview.page : pairingReview.estimate;
    return sendJson(response, 200, read(input, sessionToken, view.warehouseSync), headers);
  }
  if (action === 'workspace') {
    requireCurrentOwner(view);
    const info = workspaceInfo();
    if (!info) return sendJson(response, 403, { error: '当前实例不支持切换工作区。' });
    if (next !== null && info.blocked) return sendJson(response, 409, { error: '请先完成待上传和需核对的登记。' });
    workspace.schedule(workspaceSlot, next);
    return sendJson(response, 200, { ok: true }, headers);
  }
  let config;
  if (mode === 'receiver' && ['pairing-code', 'migration-code'].includes(action)) {
    const ticket = action === 'migration-code' ? randomBytes(32).toString('hex') : undefined;
    const pairing = await withStorageMutation((write) => {
      requireCurrentOwner(write);
      config = warehouseSyncConfig ?? newWarehouseReceiver();
      let code;
      if (ticket && !canMigrate(write.warehouseSync)) {
        throw Object.assign(new Error('仅空服务器可以首次迁入。'), { statusCode: 409 });
      }
      try { code = warehousePairingCode(config, origin, ticket); }
      catch { throw Object.assign(new Error('请从登记机可访问的 HTTPS 中心地址打开此设置。'), { statusCode: 400 }); }
      if (!warehouseSyncConfig) {
        bindWarehouseSync(write, config);
        write.warehouseSync.saveSettings(config);
      }
      return code;
    }, () => {
      warehouseSyncConfig = config;
      migrationGrant = ticket ? { config, ticket, expires: Date.now() + 600000, ownerId: actor.id } : undefined;
    });
    return sendJson(response, 200, { code: pairing }, headers);
  }
  if (mode !== 'terminal' || !['test', 'pair', 'migrate'].includes(action)) return sendJson(response, 400, { error: '请选择仓库同步操作。' });
  const current = warehouseSyncConfig;
  if (current && (action !== 'test' || code)) {
    return sendJson(response, 409, { error: '此登记机已绑定中心，原配对和本机登记均已保留。' });
  }
  config = current ?? readWarehousePairingCode(code);
  const afterOperation = current && !view.warehouseSync.head() ? view.warehouseSync.lastOperation() : '';
  const reviewHistory = action === 'test' && !current && input.reviewHistory === true;
  let { baseline, revision, reviewVersion, inventoryUnitSync, mixedBatchSync, materialLabels, memberProfiles, memberBadges, historyProof, historyIndex, reviewedMerge, migrationReady, migrationAvailable, migrationReceipt, migrationEncoding: encoding } = await checkWarehouseConnection(config, {
    initialize: !current, afterOperation, history: !current && !view.warehouseSync.canInitialize(),
    reviewHistory,
  });
  requireCurrentOwner(view);
  let plan = current ? null : view.warehouseSync.pairingPlan(baseline, historyProof, migrationReceipt);
  if (migrationReady === true && config.migrationTicket && plan?.mode === 'review' && !view.warehouseSync.head()) {
    const snapshot = view.warehouseSync.migrationSnapshot();
    if (snapshot.baseline.members.some(user => baseline.members.some(server => server.id === user.id ||
        server.username.toLowerCase() === user.username.toLowerCase()))) {
      return sendJson(response, 409, { error: '有成员与服务器所有者的登录账号重复，请先修改重复的账号。' });
    }
    serializeMigration(snapshot, encoding, jsonBodyMaxBytes);
    plan = { mode: 'migrate', localMaterials: plan.localMaterials, digest: snapshot.digest,
      members: snapshot.baseline.members.length, transactions: snapshot.history.transactions.length,
      events: snapshot.history.inventory_events.length };
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([code, revision, plan, historyProof, inventoryUnitSync, mixedBatchSync, materialLabels])).digest('hex');
  const supported = readInventoryUnitSync(inventoryUnitSync);
  if (action === 'test') {
    if (current) {
      await withStorageMutation((write) => {
        requireCurrentOwner(write);
        write.warehouseSync.saveCapabilities({ reviewVersion, mixedBatchSync, inventoryUnitSync: supported });
      }, warehouseScheduler.resume);
    }
    if (plan?.mode === 'review') {
      if (migrationAvailable === true && !plan.differences.pending && !migrationReceipt) {
        plan.migrationHint = config.migrationTicket ? 'renew' : 'request';
      }
      plan.differences = pairingReview.preview(plan.differences, sessionToken, reviewHistory
        ? { index: historyIndex, baseline, proof: historyProof, sync: view.warehouseSync,
          scope: JSON.stringify([new URL(config.destination).origin, config.warehouseId, config.deviceId]) } : undefined);
      if (mergePilot() && reviewedMerge === 1 && plan.differences.mapping) plan.differences.canPropose = true;
    } else pairingReview.clear();
    return sendJson(response, 200, { origin: new URL(config.destination).origin,
      plan, ...(plan && plan.mode !== 'review' ? { confirmation: fingerprint } : {}),
      materials: baseline.inventory.materials.length, members: baseline.members.length, mixedBatchSync: mixedBatchSync === true, inventoryUnitSync: supported }, headers);
  }
  if (plan.mode === 'review') return sendJson(response, 409, { error: '两端数据未核对一致，未更改本机库存。' });
  if (confirmation !== fingerprint) return sendJson(response, 409, { error: '请重新测试连接，核对最新库存后再开启同步。' });
  if ((action === 'migrate') !== (plan.mode === 'migrate')) return sendJson(response, 409, { error: '请重新核对迁入操作。' });
  const checkPendingMerge = () => {
    if (view.warehouseSync.pendingMerge()) throw Object.assign(new Error('请先核对上次合并的回执。'), { statusCode: 409 });
  };
  await enqueueMutation(async () => {
    checkPendingMerge();
    requirePairingOwner(view);
    if (warehouseSyncConfig) throw Object.assign(new Error('此电脑已连接服务器。'), { statusCode: 409 });
    await backupForSync(storage, backupDir);
    if (plan.mode === 'migrate') {
      const snapshot = view.warehouseSync.migrationSnapshot();
      if (snapshot.digest !== plan.digest) throw Object.assign(new Error('本机数据已变化，请重新测试连接。'), { statusCode: 409 });
      await sendMigration(config, serializeMigration(snapshot, encoding, jsonBodyMaxBytes), encoding, snapshot.digest);
    }
  });
  delete config.migrationTicket;
  if (plan.mode === 'migrate') {
    ({ baseline, revision, reviewVersion, inventoryUnitSync, mixedBatchSync, materialLabels, memberProfiles, memberBadges, historyProof, migrationReceipt } =
      await checkWarehouseConnection(config, { initialize: true, history: true }));
    plan = view.warehouseSync.pairingPlan(baseline, historyProof, migrationReceipt);
    if (plan.mode !== 'adopt') return sendJson(response, 409, { error: '服务器已收到数据，请重新核对两端库存。' });
  }
  const connection = pairing(config, { baseline, revision, reviewVersion, inventoryUnitSync, mixedBatchSync, materialLabels, memberProfiles, memberBadges }, null, plan.mode);
  await withStorageMutation(async (write) => {
    checkPendingMerge();
    if (warehouseSyncConfig || write.warehouseSync.pairingPlan(baseline, historyProof, migrationReceipt).mode !== plan.mode) {
      throw Object.assign(new Error('本机库存已变化，请重新测试连接。'), { statusCode: 409 });
    }
    await connection.install(write);
  }, connection.activate);
  return sendJson(response, 200, { ok: true }, headers);
}

async function inventoryMemberBadge(request, view, actor, input) {
  const { result, save, audit } = ownMemberBadge({ actor, scope: 'inventory', key: await deviceKey(true),
    row: view.warehouseSync.memberBadge(actor.id), input });
  if (save) {
    view.warehouseSync.saveMemberBadge(actor.id, save);
    await appendAuditLog(request, actor, { action: 'warehouse.' + audit, targetType: 'user', targetId: actor.id,
      summary: { badge_create: '生成本人个人码', badge_replace: '换发本人个人码', badge_revoke: '作废本人个人码' }[audit] });
  }
  return result;
}

const memberAction = path => path.match(/^\/api\/users\/([^/]+)(?:\/(reset-password|status|group))?$/);

async function handleMemberCommand(request, response, url, store, user, memberActionMatch) {
  if (url.pathname === '/api/users' && request.method === 'POST') {
    if (!canManageMembers(user)) return sendJson(response, 403, { error: '只有系统管理员或库存管理员可以添加成员' });
    const input = await readJsonBody(request);
    const username = String(input.username ?? '').trim();
    const password = String(input.password ?? '');
    const name = String(input.name ?? '').trim();
    const note = String(input.note ?? '').trim();
    const role = input.role ?? 'member';
    if (!mayAssignRole(isOwner(user), role)) return sendJson(response, 403, { error: '只能添加成员，库存管理员由系统管理员任命。' });
    const group = store.groups.find((candidate) => candidate.id === input.groupId) ?? store.groups.find((candidate) => candidate.isDefault);
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) return sendJson(response, 400, { error: '账号需为 3-32 位字母、数字、点、下划线或短横线' });
    if (password.length < minimumPasswordLength || password.length > 128) return sendJson(response, 400, { error: `密码需为 ${minimumPasswordLength}-128 位` });
    if (!name || name.length > 40) return sendJson(response, 400, { error: '成员姓名需为 1-40 个字符' });
    if (note.length > 300) return sendJson(response, 400, { error: '成员备注不能超过 300 个字符' });
    if (store.users.some((candidate) => candidate.username.toLowerCase() === username.toLowerCase())) return sendJson(response, 409, { error: '该账号已存在' });
    const created = makeUser(username, password, name, role, group.id);
    created.note = note;
    created.tagIds = validatedTagIds(store, input.tagIds);
    store.users.push(created);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 201, { user: publicUser(created) });
  }

  if (memberActionMatch && request.method !== 'GET') {
    if (!canManageMembers(user)) return sendJson(response, 403, { error: '只有系统管理员或库存管理员可以管理成员' });
    const targetId = decodePathSegment(memberActionMatch[1]);
    const action = memberActionMatch[2] ?? '';
    const target = store.users.find((candidate) => candidate.id === targetId);
    if (!target) return sendJson(response, 404, { error: '成员不存在' });
    if (!canManageUser(user, target)) return sendJson(response, 403, { error: '库存管理员只能管理普通成员' });

    if (!action && request.method === 'PATCH') {
      const input = await readJsonBody(request);
      const username = String(input.username ?? '').trim();
      const name = String(input.name ?? '').trim();
      const note = String(input.note ?? '').trim();
      const role = ['admin', 'inventory', 'member'].includes(input.role) ? input.role : null;
      const group = store.groups.find((candidate) => candidate.id === input.groupId);
      if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) return sendJson(response, 400, { error: '账号需为 3-32 位字母、数字、点、下划线或短横线' });
      if (!name || name.length > 40) return sendJson(response, 400, { error: '成员姓名需为 1-40 个字符' });
      if (note.length > 300) return sendJson(response, 400, { error: '成员备注不能超过 300 个字符' });
      if (!role) return sendJson(response, 400, { error: '请选择有效角色' });
      if (!group) return sendJson(response, 400, { error: '请选择有效分组' });
      if (!isOwner(target) && !mayAssignRole(isOwner(user), role, target)) return sendJson(response, 403, { error: '无权分配此身份。系统管理员只能通过交接变更。' });
      if (isOwner(target) && role !== 'admin') return sendJson(response, 400, { error: '系统管理员不能通过角色菜单降级，请先交接系统管理权限' });
      if (target.id === user.id && role !== target.role) return sendJson(response, 400, { error: '不能修改当前登录账号的角色' });
      if (store.users.some((candidate) => candidate.id !== target.id && candidate.username.toLowerCase() === username.toLowerCase())) return sendJson(response, 409, { error: '该登录账号已存在' });
      const tagIds = validatedTagIds(store, input.tagIds, target.tagIds);
      if (role !== target.role) clearSessionsForUser(target.id);
      Object.assign(target, { username, name, note, role, groupId: group.id, tagIds });
      await writeStore({ operation: 'syncStore', store });
      return sendJson(response, 200, { user: publicUser(target) });
    }

    if (action === 'reset-password' && request.method === 'POST') {
      if (warehouseSyncConfig?.mode === 'terminal') return sendJson(response, 403, { error: '请到实验室工作台重置成员密码。' });
      const input = await readJsonBody(request);
      const newPassword = String(input.newPassword ?? '');
      if (isOwner(target)) return sendJson(response, 403, { error: '系统管理员密码只能由本人修改；忘记密码时请使用服务器恢复工具' });
      if (target.id === user.id) return sendJson(response, 400, { error: '请在系统设置中修改当前账号密码' });
      if (newPassword.length < minimumPasswordLength) return sendJson(response, 400, { error: `新密码至少需要 ${minimumPasswordLength} 位` });
      if (newPassword.length > 128) return sendJson(response, 400, { error: '新密码不能超过 128 位' });
      Object.assign(target, hashPassword(newPassword));
      clearSessionsForUser(target.id);
      await writeStore({ operation: 'syncStore', store });
      return sendJson(response, 200, { user: publicUser(target) });
    }

    if (action === 'status' && request.method === 'PATCH') {
      const input = await readJsonBody(request);
      const active = Boolean(input.active);
      if (isOwner(target)) return sendJson(response, 403, { error: '系统管理员账号不能停用' });
      if (target.id === user.id && !active) return sendJson(response, 400, { error: '不能停用当前登录账号' });
      target.active = active;
      if (!active) {
        clearSessionsForUser(target.id);
        requestStorage.getStore().revokeWarehouseBadge(target.id);
      }
      await writeStore({ operation: 'syncStore', store });
      return sendJson(response, 200, { user: publicUser(target) });
    }

    if (action === 'group' && request.method === 'PATCH') {
      const input = await readJsonBody(request);
      const group = store.groups.find((candidate) => candidate.id === input.groupId);
      if (!group) return sendJson(response, 400, { error: '请选择有效分组' });
      target.groupId = group.id;
      await writeStore({ operation: 'syncStore', store });
      return sendJson(response, 200, { user: publicUser(target) });
    }

    if (!action && request.method === 'DELETE') {
      if (!isOwner(user)) return sendJson(response, 403, { error: '只有系统管理员可以删除账号。成员离组时请停用账号。' });
      if (isOwner(target)) return sendJson(response, 403, { error: '系统管理员账号不能删除，请先交接系统管理权限' });
      if (target.id === user.id) return sendJson(response, 400, { error: '不能删除当前登录账号' });
      const reservedQuantity = store.inventoryUnitBalances
        .filter((balance) => balance.accessScope === 'user' && balance.ownerUserId === target.id)
        .reduce((sum, balance) => sum + balance.quantity, 0);
      if (reservedQuantity > 0) {
        return sendJson(response, 409, { error: `该成员仍有 ${reservedQuantity} 个自用库存明细，请先由库存管理员重新开放、转交或处置后再删除账号` });
      }
      store.users = store.users.filter((candidate) => candidate.id !== target.id);
      clearSessionsForUser(target.id);
      requestStorage.getStore().removeWarehouseBadge(target.id);
      await writeStore({ operation: 'syncStore', store });
      return sendJson(response, 200, { ok: true });
    }
  }

  return sendJson(response, 405, { error: '请求方式不支持。' });
}

function sqliteEquipment(view, actor, method, input) {
  return equipmentRequest({ ...view.equipment, save: payload => view.writeStore({ operation: 'equipment', payload }) },
    actor, method, input);
}

async function pairedMemberCommand(write, request, grant, input) {
  if (input?.resource === 'equipment') {
    const actor = write.readActiveUser(grant.memberId);
    requireBadgeOwner(grant, actor);
    return sqliteEquipment(write, actor, input.method, input.payload);
  }
  const store = write.readCurrentInventoryStore();
  const user = store.users.find(row => row.id === grant.memberId && row.active);
  requireMemberAdmin(user);
  requireBadgeOwner(grant, user);
  const command = memberCommand(input, { members: managedAccounts(store, user),
    groups: store.groups, tags: store.tags }, false, store.users.map(row => [row.id, row.salt]).sort());
  if (command.list) return command.list;
  const url = new URL(command.path, 'http://127.0.0.1');
  const routed = { method: command.method, headers: request.headers, socket: request.socket };
  parsedBodies.set(routed, command.body);
  const audit = captureManagementAudit(routed, url, user);
  const buffered = createBufferedResponse();
  await handleMemberCommand(routed, buffered.response, url, store, user, memberAction(url.pathname));
  const { statusCode, payload } = buffered.result();
  if (statusCode >= 400) throw Object.assign(new Error(payload.error), { statusCode });
  await finalizeManagementAudit(routed, url, audit, payload);
  return payload;
}

async function handleApi(request, response, url) {
  if (url.pathname === memberBadgePath && request.method === 'POST' && (scopedReceiver || warehouseSyncConfig?.mode === 'receiver')) {
    const view = requestStorage.getStore();
    const session = getSession(request);
    const actor = session && view.readActiveUser(session.userId);
    if (!actor) return sendJson(response, 401, { error: '请先登录实验室工作台。' });
    const input = await readJsonBody(request);
    const result = await inventoryMemberBadge(request, view, actor, input);
    return sendJson(response, 200, result, { 'Cache-Control': 'no-store' });
  }
  if (url.pathname === warehouseSyncBaselinePath && request.method === 'GET') {
    if (scopedReceiver) {
      const view = requestStorage.getStore();
      const payload = getScopedWarehouseBaseline(view, request.headers.authorization, url.searchParams);
      if (url.searchParams.get('memberAccess') === '1') payload.memberAccess = memberVersions(payload.deviceId, view.warehouseSync.activeAccounts());
      if (url.searchParams.get('memberProfiles') === '1') payload.memberProfiles = publicProfiles(view.warehouseSync.memberProfiles());
      if (url.searchParams.get('memberBadges') === '1') payload.memberBadges = view.warehouseSync.memberBadgeDirectory();
      return sendJson(response, 200, payload, { 'Cache-Control': 'no-store' });
    }
    authorizeWarehouseUpload(warehouseSyncConfig, request.headers.authorization);
    const view = requestStorage.getStore();
    const result = await serveWarehouseBaseline(view, warehouseSyncConfig, url.searchParams, withStorageMutation);
    if (url.searchParams.get('memberAccess') === '1') result.memberAccess = memberVersions(result.deviceId, view.warehouseSync.activeAccounts());
    if (url.searchParams.get('memberProfiles') === '1') result.memberProfiles = publicProfiles(view.warehouseSync.memberProfiles());
    if (url.searchParams.get('memberBadges') === '1') result.memberBadges = view.warehouseSync.memberBadgeDirectory();
    if (url.searchParams.get('initialize') === '1' && url.searchParams.get('history') === '1') {
      result.migrationReady = Boolean(acceptsMigration(request, view.warehouseSync));
      if (mergePilot()) result.reviewedMerge = 1;
      result.migrationAvailable = canMigrate(view.warehouseSync);
      if (result.migrationReady) result.migrationEncoding = migrationEncoding;
      result.migrationReceipt = view.warehouseSync.migrationReceipt();
    }
    return sendJson(response, 200, result, { 'Cache-Control': 'no-store' });
  }
  if ([warehouseSyncReceivePath, warehouseSyncResolvePath].includes(url.pathname) && request.method === 'POST') {
    if (scopedReceiver) return sendJson(response, 200, await receiveScopedWarehouseOperation(
      requestStorage.getStore(), request.headers.authorization, await readJsonBody(request), url.pathname === warehouseSyncResolvePath,
    ), { 'Cache-Control': 'no-store' });
    const receipt = await receiveWarehouseOperation(
      requestStorage.getStore(), warehouseSyncConfig, await readJsonBody(request), createWarehouseLineWriter(), registerWarehouseWorkbench,
      url.pathname === warehouseSyncResolvePath,
    );
    return sendJson(response, 200, receipt);
  }
  if ((url.pathname === '/api/warehouse/sync-status' && request.method === 'GET')
    || (url.pathname === '/api/warehouse/sync-retry' && request.method === 'POST')) {
    if (!warehouseLocalRequest(request) || (!warehouseEnabled && warehouseSyncConfig?.mode !== 'terminal')) {
      return sendJson(response, 404, { error: '仓库补传未启用。' });
    }
    const session = getSession(request);
    const view = requestStorage.getStore();
    const actor = session && view.readActiveUser(session.userId);
    if (actor?.role !== 'admin') {
      return sendJson(response, 403, { error: '请先在工作台以管理员身份登录。' });
    }
    if (request.method === 'POST') {
      const { receipt, note, action, attempt, review } = retryWarehouseConflict(view, warehouseSyncConfig, await readJsonBody(request), actor,
        (...args) => warehouseCorrections(view, ...args));
      await appendAuditLog(request, actor, {
        action: action === 'retry' ? 'warehouse.sync_retry' : 'warehouse.sync_resolve', targetType: 'warehouse_sync', targetId: receipt.operationId,
        summary: { retry: '复核后重新提交仓库登记', reduce: '提交仓库登记调减决定', void: '提交仓库登记作废决定' }[action],
        before: receipt, after: { note, attempt, action, ...(review ? { review } : {}) },
      });
    }
    return sendJson(response, 200, warehouseSyncStatus(view, warehouseSyncConfig, warehouseScheduler.snapshot()));
  }
  if (url.pathname.startsWith('/api/warehouse/')) {
    if (!warehouseEnabled || !warehouseLocalRequest(request)) return sendJson(response, 404, { error: '仓库终端未启用。' });
    return warehouseTerminal.handle(request, response, url, requestStorage.getStore());
  }
  if (url.pathname === '/api/health' && request.method === 'GET') {
    if (url.searchParams.get('detail') !== '1') {
      const payload = { ok: true, version: appVersion, build: currentBuildInfo() };
      if (instanceExpiresAtMs !== null) payload.entitlement = instanceEntitlementExpired() ? 'expired' : 'active';
      return sendJson(response, 200, payload);
    }
    const suppliedToken = String(request.headers['x-openlabstock-health-token'] ?? '');
    if (!healthTokenMatches(suppliedToken)) return sendJson(response, 401, { error: '健康诊断未授权' });
    const database = (requestStorage.getStore() ?? storage.readView).healthCheck();
    let databaseBytes = null;
    try {
      databaseBytes = (await stat(storage.databasePath)).size;
    } catch {
      databaseBytes = null;
    }
    const ok = database.integrity === 'ok' && database.foreignKeys;
    const { backup } = await backupStatus();
    return sendJson(response, ok ? 200 : 503, {
      format: 1,
      ok,
      instanceId: instanceId || null,
      observedAt: new Date().toISOString(),
      version: appVersion,
      build: currentBuildInfo(),
      schemaVersion: database.schemaVersion,
      uptimeSeconds: Math.floor(process.uptime()),
      database: {
        integrity: database.integrity,
        foreignKeys: database.foreignKeys,
        bytes: databaseBytes,
      },
      backup,
      entitlement: instanceExpiresAtMs === null ? 'unlimited' : instanceEntitlementExpired() ? 'expired' : 'active',
    });
  }

  if (url.pathname === '/api/brand-icon' && (request.method === 'GET' || request.method === 'HEAD')) {
    const view = requestStorage.getStore() ?? storage.readView;
    return sendBrandIcon(request, response, view.readSettings() ?? defaultSettings, url.searchParams.get('v'));
  }

  if (url.pathname === '/api/public-settings' && (request.method === 'GET' || request.method === 'HEAD')) {
    const view = requestStorage.getStore() ?? storage.readView;
    return sendJson(response, 200, {
      settings: publicSettings(view.readSettings() ?? defaultSettings),
      ...(canEnterWarehouse(request) ? { warehouseEntry: true } : {}),
      version: appVersion,
      build: currentBuildInfo(),
    });
  }

  if (url.pathname === '/api/login' && request.method === 'POST') {
    const { username = '', password = '' } = await readJsonBody(request);
    const attempt = loginAttemptState(request, username);
    if (attempt.limited) {
      return sendJson(response, 429, { error: '登录尝试过多，请 15 分钟后再试' }, {
        'Retry-After': String(attempt.retryAfterSeconds),
      });
    }
    if (String(password).length > 128) {
      loginProtection.recordFailure(attempt);
      return sendJson(response, 401, { error: '账号或密码不正确' });
    }
    const view = requestStorage.getStore();
    const user = passwordUser(view, request, String(username).trim(), String(password));
    if (!user) {
      loginProtection.recordFailure(attempt);
      return sendJson(response, 401, { error: '账号或密码不正确' });
    }
    loginProtection.resetAccount(attempt);
    user.lastLoginAt = new Date().toISOString();
    view.updateUserLastLogin(user.id, user.lastLoginAt);
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const expires = Math.min(now + sessionMaxAgeMs, preparedLogins.get(request)?.result.grant?.expiresAt ?? Infinity);
    view.createSession(token, user.id, expires);
    rememberBadgeTicket(token, preparedLogins.get(request));
    return sendJson(response, 200, { user: publicUser(user) }, { 'Set-Cookie': `${sessionCookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.ceil((expires - now) / 1000)}${secureCookieSuffix(request)}` });
  }

  if (url.pathname === '/api/logout' && request.method === 'POST') {
    const token = parseCookies(request.headers.cookie)[sessionCookieName];
    if (token) requestStorage.getStore().deleteSession(token);
    forgetBadgeTicket(token);
    return sendJson(response, 200, { ok: true }, { 'Set-Cookie': `${sessionCookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookieSuffix(request)}` });
  }

  const session = getSession(request);
  if (!session) return sendJson(response, 401, { error: '请先登录' });

  if (url.pathname === equipmentPath) {
    const view = requestStorage.getStore() ?? storage.readView;
    if (warehouseSyncConfig?.mode === 'terminal') return sendJson(response, 403, { error: '请使用已联网的实验室工作台。' });
    const input = request.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJsonBody(request);
    return sendJson(response, 200, await sqliteEquipment(view, view.readActiveUser(session.userId), request.method, input));
  }

  if (url.pathname === '/api/admin/database-restore/authorize' && request.method === 'POST') {
    const user = requestStorage.getStore().readActiveUser(session.userId);
    if (!user) return sendJson(response, 401, { error: '账号已停用' });
    if (!isOwner(user)) return sendJson(response, 403, { error: '只有系统管理员可以恢复数据库' });
    const input = await readJsonBody(request);
    if (!verifyPassword(String(input.currentPassword ?? ''), user)) return sendJson(response, 400, { error: '当前密码不正确' });
    cleanupRestoreAuthorizations();
    const token = randomBytes(32).toString('hex');
    restoreAuthorizations.set(token, { userId: user.id, expiresAt: Date.now() + 5 * 60_000 });
    return sendJson(response, 200, { token, expiresInSeconds: 300, maxBytes: databaseUploadMaxBytes });
  }

  if (url.pathname === '/api/admin/maintenance-status' && request.method === 'GET') {
    const view = requestStorage.getStore() ?? storage.readView;
    const user = view.readActiveUser(session.userId);
    if (!user) return sendJson(response, 401, { error: '账号已停用' });
    if (!isSystemAdmin(user)) return sendJson(response, 403, { error: '只有系统管理员可以查看系统状态' });
    if (url.searchParams.get('scope') === 'windows-update') {
      if (!checkWindowsUpdate) return sendJson(response, 404, { error: '仅 Windows 本地版可检查更新' });
      try {
        return sendJson(response, 200, await checkWindowsUpdate());
      } catch {
        return sendJson(response, 503, { error: '无法确认最新版本，请联网后重试。' });
      }
    }
    if (url.searchParams.get('scope') === 'protection') {
      if (automaticBackup) return sendJson(response, 200, await automaticBackup.protection(isOwner(user)));
      const manual = await readLatestBackupStatus(backupDir);
      return sendJson(response, 200, { kind: 'manual', location: isOwner(user) ? backupDir : '服务器备份目录',
        issue: 'unconfigured', snapshotAt: manual.status === 'ok' ? manual.createdAt : null,
        observedAt: new Date().toISOString() });
    }
    if (url.searchParams.get('scope') === 'automatic-backup') {
      if (!isOwner(user)) return sendJson(response, 403, { error: '只有系统管理员可以查看自动备份详情' });
      return sendJson(response, 200, { automaticBackup: await automaticBackup?.status() ?? null,
        ...(automaticBackup ? { backupCopy: await automaticBackup.copyStatus() } : {}) });
    }
    const database = view.healthCheck();
    let databaseBytes = null;
    try {
      databaseBytes = (await stat(storage.databasePath)).size;
    } catch {
      databaseBytes = null;
    }
    const backupInfo = await backupStatus();
    return sendJson(response, 200, {
      format: 1,
      ok: database.integrity === 'ok' && database.foreignKeys,
      observedAt: new Date().toISOString(),
      version: appVersion,
      schemaVersion: database.schemaVersion,
      uptimeSeconds: Math.floor(process.uptime()),
      database: {
        integrity: database.integrity,
        foreignKeys: database.foreignKeys,
        bytes: databaseBytes,
      },
      ...backupInfo,
    });
  }

  if (url.pathname === '/api/audit-logs' && request.method === 'GET') {
    const view = requestStorage.getStore() ?? storage.readView;
    const user = view.readActiveUser(session.userId);
    if (!user) return sendJson(response, 401, { error: '账号已停用' });
    if (!isSystemAdmin(user)) return sendJson(response, 403, { error: '只有系统管理员可以查看系统审计记录' });
    const options = auditPageOptions(url);
    const exportAll = url.searchParams.get('mode') === 'export';
    const page = view.queryAuditLogs({ ...options, cursor: exportAll ? null : options.cursor, exportAll });
    return sendJson(response, 200, {
      items: page.items,
      total: page.total,
      hasMore: page.hasMore,
      nextCursor: encodeAuditCursor(page.nextCursor),
      exportedAt: exportAll ? new Date().toISOString() : undefined,
    });
  }

  if (url.pathname === '/api/stocktakes' || url.pathname.startsWith('/api/stocktakes/')) {
    const result = await stocktakeResponse({
      method: request.method,
      pathname: url.pathname,
      view: requestStorage.getStore() ?? storage.readView,
      userId: session.userId,
      canManageInventory,
      readInput: () => readJsonBody(request),
      writeStocktake: writeStore,
      auditStocktake: (actor, entry) => appendAuditLog(request, actor, entry),
    });
    if (result) return sendJson(response, result.statusCode, result.body);
  }

  if (url.pathname === '/api/inventory-events' && request.method === 'GET') {
    const materialId = String(url.searchParams.get('materialId') ?? '');
    const unitId = String(url.searchParams.get('unitId') ?? '');
    const query = String(url.searchParams.get('q') ?? '').trim().toLocaleLowerCase('zh-CN');
    const requestedLimit = Number(url.searchParams.get('limit') ?? 200);
    const limit = Number.isInteger(requestedLimit) ? Math.min(500, Math.max(1, requestedLimit)) : 200;
    const view = requestStorage.getStore() ?? storage.readView;
    if (!view.readActiveUser(session.userId)) return sendJson(response, 401, { error: '账号已停用' });
    return sendJson(response, 200, view.queryInventoryEventPage({ materialId, unitId, query, limit }));
  }

  if (url.pathname === '/api/transactions' && request.method === 'GET') {
    const view = requestStorage.getStore() ?? storage.readView;
    if (url.searchParams.get('mode') === 'receipt') {
      const requestId = warehouseRegistrationRequestId(url.searchParams.get('requestId'));
      const receipt = view.readStockReceipt(session.userId, requestId);
      const { queued, ...transaction } = receipt ?? {};
      return sendJson(response, 200, receipt
        ? { requestId, state: queued ? 'local' : 'saved', transaction }
        : { requestId, state: 'unknown' }, { 'Cache-Control': 'no-store' });
    }
    const result = readTransactionsResponse({
      warehouseNames: scopedReceiver && view.hasWarehouseBalances() ? view.warehouseNames() : undefined,
      url,
      session,
      view,
      canViewAllTransactions,
      formatExportSnapshot,
    });
    return sendJson(response, result.statusCode, result.body);
  }

  if (scopedReceiver && url.pathname === '/api/warehouse-transfers' && ['GET', 'POST'].includes(request.method)) {
    const view = requestStorage.getStore() ?? storage.readView;
    const user = view.readActiveUser(session.userId);
    if (!user) return sendJson(response, 401, { error: '账号已停用' });
    if (!view.hasWarehouseBalances()) return sendJson(response, 409, { error: '请先完成库存分仓。' });
    if (request.method === 'GET') {
      if (!canViewAllTransactions(user)) return sendJson(response, 403, { error: '无权查看调拨记录。' });
      const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
      const limit = Number(url.searchParams.get('limit') ?? 30);
      if (!Number.isSafeInteger(before) || before < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        return sendJson(response, 400, { error: '请重新加载调拨记录。' });
      }
      const page = view.transferPage(url.searchParams.get('warehouseId'), before, limit);
      return sendJson(response, 200, { ...page, warehouseNames: view.warehouseNames() });
    }
    if (!canManageInventory(user)) return sendJson(response, 403, { error: '请联系库存管理员办理调拨。' });
    const { materialId, fromId, toId, quantity } = await readJsonBody(request) ?? {};
    if (![materialId, fromId, toId].every(value => typeof value === 'string' && value.trim())
        || !Number.isFinite(quantity) || quantity <= 0) return sendJson(response, 400, { error: '请核对耗材、仓库和调拨数量。' });
    const id = warehouseRegistrationRequestId(request.headers['x-request-id']);
    const result = view.transferWarehouseStock({ id, materialId, fromId, toId, quantity }, user, view.readGroup(user.groupId));
    if (result.error) return sendJson(response, 409, result);
    return sendJson(response, result.replay ? 200 : 201, { transfer: result.transfer });
  }

  if (scopedReceiver && url.pathname === '/api/warehouse-balances' && request.method === 'GET') {
    const view = requestStorage.getStore() ?? storage.readView;
    if (!view.readActiveUser(session.userId)) return sendJson(response, 401, { error: '账号已停用' });
    if (!view.hasWarehouseBalances()) return sendJson(response, 409, { error: '请联系所有者先完成库存分仓。' });
    if (url.searchParams.has('warehouseId')) {
      const warehouseId = url.searchParams.get('warehouseId');
      if (url.searchParams.has('materialId') || !Object.hasOwn(view.warehouseNames(), warehouseId)) {
        return sendJson(response, 400, { error: '请选择一个有效仓库。' });
      }
      return sendJson(response, 200, view.warehouseStock(warehouseId));
    }
    return sendJson(response, 200, view.materialWarehouses(url.searchParams.get('materialId') ?? ''));
  }

  if (url.pathname === '/api/transactions' && request.method === 'POST') {
    const view = requestStorage.getStore();
    const user = view.readActiveUser(session.userId);
    if (!user) return sendJson(response, 401, { error: '账号已停用' });
    const input = await readJsonBody(request);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return sendJson(response, 400, { error: '请提交有效的登记内容' });
    }
    if (hasMaterialDetails(input) && (input.type !== 'in' || !canManageInventory(user) || warehouseSyncConfig?.mode === 'terminal')) {
      return sendJson(response, 403, { error: '只有库存管理员及以上身份可在主库入库时修改耗材资料' });
    }
    if (scopedReceiver && (!view.hasWarehouseBalances() || typeof input?.warehouseId !== 'string' || !input.warehouseId.trim())) {
      return sendJson(response, 409, { error: '请先完成库存分仓并选择登记仓库。' });
    }
    if (scopedReceiver || warehouseSyncConfig?.mode === 'terminal') {
      return registerAndQueueWorkbench(request, response, view, user, 'quantity', input?.materialId, input);
    }
    const header = request.headers['x-request-id'];
    if (header === undefined) return sendJson(response, 201, await registerQuantity(view, user, input));

    // The writer transaction covers both the movement and its receipt. Compare
    // the original form before resolving names or applying today's stock limits.
    const id = warehouseRegistrationRequestId(header);
    const fields = Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const hash = createHash('sha256').update(JSON.stringify(['quantity', fields])).digest('hex');
    const prior = view.findWarehouseReceipt(user.id, id);
    if (prior) {
      if (prior.input_hash !== hash) return sendJson(response, 409, { error: '此登记编号已用于不同的内容，请重新打开表单。' });
      return sendJson(response, 200, JSON.parse(prior.result));
    }
    const result = await registerQuantity(view, user, input);
    view.saveWarehouseReceipt(user.id, id, hash, JSON.stringify(result));
    return sendJson(response, 201, result);
  }

  const directTransactionCorrectionMatch = url.pathname.match(/^\/api\/transactions\/([^/]+)\/correction$/);
  if (directTransactionCorrectionMatch && request.method === 'POST') {
    const view = requestStorage.getStore();
    const user = view.readActiveUser(session.userId);
    if (!user) return sendJson(response, 401, { error: '账号已停用' });
    const repository = quantityRepository(view, writeStore);
    const original = repository.readTransaction(decodePathSegment(directTransactionCorrectionMatch[1]));
    if (!original) return sendJson(response, 404, { error: '原始登记不存在' });

    // Unit-tracked corrections still require the full balance and ownership model below.
    if (!original.inventoryUnitId) {
      const result = await executeQuantityCorrection({
        original, readInput: () => readJsonBody(request), repository, user,
        now: () => new Date(), createId: randomUUID,
      });
      if (!result.ok) return sendJson(response, { invalid: 400, forbidden: 403, conflict: 409, not_found: 404 }[result.reason], { error: result.error });
      return sendJson(response, 201, { transaction: result.transaction, material: result.material });
    }
  }

  if (url.pathname === '/api/import' && request.method === 'POST') {
    const view = requestStorage.getStore();
    const user = view.readActiveUser(session.userId);
    if (!user) return sendJson(response, 401, { error: '账号已停用' });
    if (!canManageInventory(user)) return sendJson(response, 403, { error: '只有库存管理员及以上身份可以批量导入' });
    const input = await readJsonBody(request);
    const result = await executeQuantityImport({
      rows: input.rows,
      repository: quantityRepository(view, writeStore),
      user,
    });
    if (!result.ok) return sendJson(response, result.reason === 'conflict' ? 409 : 400, { error: result.error });
    return sendJson(response, 200, { imported: result.imported, adjustments: result.adjustments });
  }

  // Member changes require current roles, groups and reserved balances, never movement history.
  const memberActionMatch = memberAction(url.pathname);
  const memberWrite = (url.pathname === '/api/users' && request.method === 'POST')
    || (memberActionMatch && ['PATCH', 'DELETE'].includes(request.method));
  const currentInventoryRequest = (
    url.pathname === '/api/inventory-units'
    || /^\/api\/inventory-units\/[^/]+\/(operation|status)$/.test(url.pathname)
    || url.pathname === '/api/inventory-anomalies'
    || url.pathname === '/api/inventory-anomalies/position/resolve'
    || url.pathname === '/api/inventory-statuses'
    || /^\/api\/inventory-statuses\/[^/]+$/.test(url.pathname)
  );
  const view = requestStorage.getStore();
  let observedAtMs = Date.now();
  let bootstrapActivity;
  let store;
  if ((currentInventoryRequest || memberWrite) && view?.readCurrentInventoryStore) {
    store = view.readCurrentInventoryStore();
  } else if (view?.readStoreSnapshot) {
    const snapshot = url.pathname === '/api/bootstrap' && request.method === 'GET' && view.readBootstrapSnapshot
      ? view.readBootstrapSnapshot(bootstrapTransactionLimit, (users) => {
        const actor = users.find((candidate) => candidate.id === session.userId && candidate.active);
        return actor && canViewAllTransactions(actor) ? '' : session.userId;
      }, session.userId)
      : view.readStoreSnapshot();
    bootstrapActivity = snapshot.activity;
    store = normalizeStore(snapshot.store);
    const parsedObservedAt = Date.parse(snapshot.exportedAt);
    if (Number.isFinite(parsedObservedAt)) observedAtMs = parsedObservedAt;
  } else {
    store = await readStore();
  }
  const user = store.users.find((candidate) => candidate.id === session.userId && candidate.active);
  if (!user) return sendJson(response, 401, { error: '账号已停用' });

  if (url.pathname === '/api/bootstrap' && request.method === 'GET') {
    const warehouseSettings = warehouseSettingsMode(request, user);
    const emptyLedger = workspace && warehouseSettings === 'terminal' && !warehouseSyncConfig
      && (requestStorage.getStore() ?? storage.readView).warehouseSync.canInitialize();
    const selection = emptyLedger ? workspace.status() : null;
    const firstLedger = selection && !selection.next && selection.active === workspaceSlot
      && !(workspaceSlot === 'local' && selection.hasSecondary) ? workspaceSlot : null;
    return sendJson(response, 200, { ...formatBootstrap(store, user, observedAtMs, bootstrapActivity), warehouseSettings,
      ...(canEnterWarehouse(request) ? { warehouseEntry: true } : {}),
      ...(warehouseSyncConfig?.mode === 'terminal' ? {
        pairedTerminal: true, labDirectory: view.warehouseSync.labDirectory(warehouseSyncConfig),
        localMaintenance: view.warehouseSync.isLocalSetupOwner(user.id),
        labelOrigin: new URL(warehouseSyncConfig.destination).origin,
      } : {}),
      ...(scopedReceiver || warehouseSyncConfig?.mode === 'receiver' ? { memberBadge: true } : {}),
      ...(scopedReceiver ? { warehouseSelection: true, warehouseNames: view.warehouseNames() } : {}),
      ...(firstLedger ? { firstLedger } : {}),
      ...(workspace && warehouseEnabled && warehouseSettings === 'terminal' ? { startupPage: workspace.startupPage() } : {}),
      warehouseCredentials: warehouseEnabled && warehouseLocalRequest(request) });
  }

  if (url.pathname === '/api/settings' && request.method === 'PATCH') {
    if (!canManageSettings(user)) return sendJson(response, 403, { error: '只有系统管理员可以修改实验室信息' });
    const input = await readJsonBody(request);
    const appName = String(input.appName ?? '').trim();
    const labName = String(input.labName ?? '').trim();
    if (!appName) return sendJson(response, 400, { error: '请填写系统显示名称' });
    if (appName.length > 30) return sendJson(response, 400, { error: '系统显示名称不能超过 30 个字符' });
    if (!labName) return sendJson(response, 400, { error: '请填写实验室名称' });
    if (labName.length > 100) return sendJson(response, 400, { error: '实验室名称不能超过 100 个字符' });
    const alertPreferences = { ...(store.settings.alertPreferences ?? defaultSettings.alertPreferences) };
    if (input.alertPreferences !== undefined) {
      if (!input.alertPreferences || typeof input.alertPreferences !== 'object' || Array.isArray(input.alertPreferences)) {
        return sendJson(response, 400, { error: '首页预警设置格式不正确' });
      }
      for (const field of ['showOutOfStock', 'showLowStock', 'showExpiry']) {
        if (input.alertPreferences[field] !== undefined && typeof input.alertPreferences[field] !== 'boolean') {
          return sendJson(response, 400, { error: '首页预警设置必须使用开关值' });
        }
        if (input.alertPreferences[field] !== undefined) alertPreferences[field] = input.alertPreferences[field];
      }
    }
    store.settings = {
      appName,
      labName,
      brandIcon: normalizeUpdatedBrandIcon(input.brandIcon, store.settings.brandIcon),
      alertPreferences,
    };
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { settings: { ...publicSettings(store.settings), alertPreferences } });
  }

  if (url.pathname === '/api/groups' && request.method === 'POST') {
    if (!canManageSettings(user)) return sendJson(response, 403, { error: '只有系统管理员可以添加分组' });
    const input = await readJsonBody(request);
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 40) return sendJson(response, 400, { error: '分组名称需为 1-40 个字符' });
    if (store.groups.some((group) => group.name.toLowerCase() === name.toLowerCase())) return sendJson(response, 409, { error: '该分组名称已存在' });
    const group = { id: randomUUID(), name, isDefault: false };
    store.groups.push(group);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 201, { group });
  }

  const groupActionMatch = url.pathname.match(/^\/api\/groups\/([^/]+)$/);
  if (groupActionMatch && ['PATCH', 'DELETE'].includes(request.method ?? '')) {
    if (!canManageSettings(user)) return sendJson(response, 403, { error: '只有系统管理员可以管理分组' });
    const groupId = decodePathSegment(groupActionMatch[1]);
    const group = store.groups.find((candidate) => candidate.id === groupId);
    if (!group) return sendJson(response, 404, { error: '分组不存在' });
    if (request.method === 'PATCH') {
      const input = await readJsonBody(request);
      if (input.name !== undefined) {
        const name = String(input.name).trim();
        if (!name || name.length > 40) return sendJson(response, 400, { error: '分组名称需为 1-40 个字符' });
        if (store.groups.some((candidate) => candidate.id !== group.id && candidate.name.toLowerCase() === name.toLowerCase())) return sendJson(response, 409, { error: '该分组名称已存在' });
        group.name = name;
      }
      if (input.isDefault === true) store.groups.forEach((candidate) => { candidate.isDefault = candidate.id === group.id; });
      await writeStore({ operation: 'syncStore', store });
      return sendJson(response, 200, { group });
    }
    if (store.groups.length <= 1) return sendJson(response, 400, { error: '至少需要保留一个分组' });
    if (store.users.some((candidate) => candidate.groupId === group.id)) return sendJson(response, 409, { error: '请先将该组成员移动到其他分组' });
    store.groups = store.groups.filter((candidate) => candidate.id !== group.id);
    if (group.isDefault) store.groups[0].isDefault = true;
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === '/api/tags' && request.method === 'POST') {
    if (!canManageSettings(user)) return sendJson(response, 403, { error: '只有系统管理员可以添加标签' });
    const input = await readJsonBody(request);
    const name = String(input.name ?? '').trim();
    if (!name || name.length > 24) return sendJson(response, 400, { error: '标签名称需为 1-24 个字符' });
    if (store.tags.length >= 50) return sendJson(response, 409, { error: '成员标签最多创建 50 个，请合并重复标签' });
    if (store.tags.some((tag) => tag.name.toLowerCase() === name.toLowerCase())) return sendJson(response, 409, { error: '该标签名称已存在' });
    const tag = { id: randomUUID(), name };
    store.tags.push(tag);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 201, { tag });
  }

  const tagActionMatch = url.pathname.match(/^\/api\/tags\/([^/]+)$/);
  if (tagActionMatch && ['PATCH', 'DELETE'].includes(request.method ?? '')) {
    if (!canManageSettings(user)) return sendJson(response, 403, { error: '只有系统管理员可以管理标签' });
    const tagId = decodePathSegment(tagActionMatch[1]);
    const tag = store.tags.find((candidate) => candidate.id === tagId);
    if (!tag) return sendJson(response, 404, { error: '标签不存在' });
    if (request.method === 'PATCH') {
      const input = await readJsonBody(request);
      const name = String(input.name ?? '').trim();
      if (!name || name.length > 24) return sendJson(response, 400, { error: '标签名称需为 1-24 个字符' });
      if (store.tags.some((candidate) => candidate.id !== tag.id && candidate.name.toLowerCase() === name.toLowerCase())) return sendJson(response, 409, { error: '该标签名称已存在' });
      tag.name = name;
      await writeStore({ operation: 'syncStore', store });
      return sendJson(response, 200, { tag });
    }
    store.tags = store.tags.filter((candidate) => candidate.id !== tag.id);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === '/api/materials' && request.method === 'POST') {
    if (!canManageInventory(user)) return sendJson(response, 403, { error: '只有库存管理员及以上身份可以新增耗材' });
    const input = await readJsonBody(request);
    const name = String(input.name ?? '').trim();
    const category = String(input.category ?? '').trim();
    const spec = String(input.spec ?? '').trim();
    const unit = String(input.unit ?? '').trim();
    const safetyStock = Number(input.safetyStock ?? 0);
    let expiryWarningDays;
    try {
      expiryWarningDays = normalizeExpiryWarningDays(input.expiryWarningDays);
    } catch (error) {
      return sendJson(response, 400, { error: error.message });
    }
    const trackingMode = String(input.trackingMode ?? 'quantity');
    const positionCodeHelp = String(input.positionCodeHelp ?? '').trim();
    const usageContextHelp = String(input.usageContextHelp ?? '').trim();
    if (!name || name.length > 120) return sendJson(response, 400, { error: '耗材名称需为 1-120 个字符' });
    if (!category || category.length > 80) return sendJson(response, 400, { error: '请填写有效分类' });
    if (spec.length > 120) return sendJson(response, 400, { error: '规格、型号不能超过 120 个字符' });
    if (!unit || unit.length > 20) return sendJson(response, 400, { error: '请填写有效单位' });
    if (!Number.isFinite(safetyStock) || safetyStock < 0) return sendJson(response, 400, { error: '安全库存必须是大于或等于 0 的数字' });
    if (!['quantity', 'stateful', 'tracked'].includes(trackingMode)) return sendJson(response, 400, { error: '请选择有效的库存追踪模式' });
    if (positionCodeHelp.length > 200 || usageContextHelp.length > 200) return sendJson(response, 400, { error: '登记字段说明不能超过 200 个字符' });
    const duplicate = similarMaterial(store, name);
    if (duplicate) return sendJson(response, 409, { error: `可能与已有耗材“${duplicate.name}”重复；不同规格请在名称中写明，例如“移液枪头 200 μL”` });
    const material = {
      id: randomUUID(), name, category, spec, unit, safetyStock, expiryWarningDays, quantity: 0,
      active: true,
      trackingMode,
      positionCodeHelp,
      usageContextHelp,
      storageLocation: '', materialNote: '', ...catalogDetails(input),
      updatedAt: new Date().toISOString(),
    };
    store.materials.push(material);
    if (trackingMode !== 'quantity') {
      ensureDefaultInventoryStatuses(store, material.id);
      if (trackingMode === 'stateful') createAggregateUnit(store, material.id);
    }
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 201, { material });
  }

  const materialActionMatch = url.pathname.match(/^\/api\/materials\/([^/]+)$/);
  if (materialActionMatch && request.method === 'PATCH') {
    if (!canManageInventory(user)) return sendJson(response, 403, { error: '只有库存管理员及以上身份可以维护耗材信息' });
    const material = store.materials.find((candidate) => candidate.id === decodePathSegment(materialActionMatch[1]));
    if (!material) return sendJson(response, 404, { error: '耗材不存在' });
    const input = await readJsonBody(request);
    const name = String(input.name ?? '').trim();
    const category = String(input.category ?? '').trim();
    const spec = String(input.spec ?? '').trim();
    const unit = String(input.unit ?? '').trim();
    const safetyStock = Number(input.safetyStock);
    let expiryWarningDays;
    try {
      expiryWarningDays = normalizeExpiryWarningDays(input.expiryWarningDays, material.expiryWarningDays);
    } catch (error) {
      return sendJson(response, 400, { error: error.message });
    }
    const trackingMode = input.trackingMode === undefined ? material.trackingMode : String(input.trackingMode);
    const positionCodeHelp = String(input.positionCodeHelp ?? material.positionCodeHelp ?? '').trim();
    const usageContextHelp = String(input.usageContextHelp ?? material.usageContextHelp ?? '').trim();
    if (!name || name.length > 120) return sendJson(response, 400, { error: '耗材名称需为 1-120 个字符' });
    if (!category || category.length > 80) return sendJson(response, 400, { error: '请填写有效分类' });
    if (spec.length > 120) return sendJson(response, 400, { error: '规格、型号不能超过 120 个字符' });
    if (!unit || unit.length > 20) return sendJson(response, 400, { error: '请填写有效单位' });
    if (!Number.isFinite(safetyStock) || safetyStock < 0) return sendJson(response, 400, { error: '安全库存必须是大于或等于 0 的数字' });
    if (!['quantity', 'stateful', 'tracked'].includes(trackingMode)) return sendJson(response, 400, { error: '请选择有效的库存追踪模式' });
    if (positionCodeHelp.length > 200 || usageContextHelp.length > 200) return sendJson(response, 400, { error: '登记字段说明不能超过 200 个字符' });
    const duplicate = similarMaterial(store, name, material.id);
    if (duplicate) return sendJson(response, 409, { error: `可能与已有耗材“${duplicate.name}”重复；请在名称中保留清楚的规格差异` });
    if (unit !== material.unit && material.quantity !== 0) {
      return sendJson(response, 409, { error: `当前仍有 ${material.quantity} ${material.unit} 库存，不能直接更改单位；请先将库存调整为 0` });
    }
    Object.assign(material, { name, category, spec, unit, safetyStock, expiryWarningDays, positionCodeHelp, usageContextHelp, ...catalogDetails(input, material), updatedAt: new Date().toISOString() });
    configureMaterialTracking(store, material, trackingMode, user, String(input.initialStatusId ?? ''));
    material.updatedAt = new Date().toISOString();
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { material });
  }

  const materialStatusMatch = url.pathname.match(/^\/api\/materials\/([^/]+)\/status$/);
  if (materialStatusMatch && request.method === 'PATCH') {
    if (!canManageInventory(user)) return sendJson(response, 403, { error: '只有库存管理员及以上身份可以管理耗材状态' });
    const material = store.materials.find((candidate) => candidate.id === decodePathSegment(materialStatusMatch[1]));
    if (!material) return sendJson(response, 404, { error: '耗材不存在' });
    const input = await readJsonBody(request);
    const status = ['active', 'archived'].includes(input.status) ? input.status : null;
    if (!status) return sendJson(response, 400, { error: '请选择有效的耗材状态' });
    if (status !== 'active' && material.quantity !== 0) {
      return sendJson(response, 409, { error: `当前仍有 ${material.quantity} ${material.unit} 库存，请先通过出库或库存调整归零` });
    }
    material.active = status === 'active';
    material.updatedAt = new Date().toISOString();
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { material });
  }

  if (materialActionMatch && request.method === 'DELETE') {
    if (!isSystemAdmin(user)) return sendJson(response, 403, { error: '只有系统管理员可以彻底删除耗材' });
    const material = store.materials.find((candidate) => candidate.id === decodePathSegment(materialActionMatch[1]));
    if (!material) return sendJson(response, 404, { error: '耗材不存在' });
    if (material.quantity !== 0) return sendJson(response, 409, { error: '仍有库存的耗材不能彻底删除' });
    const unitIds = new Set(store.inventoryUnits.filter((unit) => unit.materialId === material.id).map((unit) => unit.id));
    if (store.inventoryUnitBalances.some((balance) => unitIds.has(balance.inventoryUnitId))) {
      return sendJson(response, 409, { error: '该耗材仍有库存单元明细，请先完成出库或处置' });
    }
    store.materials = store.materials.filter((candidate) => candidate.id !== material.id);
    store.inventoryStatuses = store.inventoryStatuses.filter((status) => status.materialId !== material.id);
    store.inventoryUnits = store.inventoryUnits.filter((unit) => unit.materialId !== material.id);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === '/api/inventory-statuses' && request.method === 'POST') {
    if (!canManageInventory(user)) return sendJson(response, 403, { error: '只有库存管理员及以上身份可以新增库存状态' });
    const input = await readJsonBody(request);
    const material = store.materials.find((candidate) => candidate.id === String(input.materialId ?? ''));
    if (!material) return sendJson(response, 404, { error: '耗材不存在' });
    if (material.trackingMode === 'quantity') return sendJson(response, 409, { error: '请先为该耗材启用状态管理' });
    const name = String(input.name ?? '').trim();
    const requestedCode = String(input.code ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    const code = requestedCode || `status-${randomUUID().slice(0, 8)}`;
    if (!name || name.length > 30) return sendJson(response, 400, { error: '状态名称需为 1-30 个字符' });
    if (statusesForMaterial(store, material.id, { includeInactive: true }).length >= 20) return sendJson(response, 409, { error: '单个耗材最多配置 20 个状态' });
    if (store.inventoryStatuses.some((status) => status.materialId === material.id && (status.code === code || status.name.toLowerCase() === name.toLowerCase()))) {
      return sendJson(response, 409, { error: '该耗材已存在同名或同代码状态' });
    }
    const status = {
      id: randomUUID(), materialId: material.id, code, name,
      usable: input.terminal === true ? false : input.usable !== false, terminal: input.terminal === true, active: true,
      sortOrder: Number.isInteger(Number(input.sortOrder)) ? Number(input.sortOrder) : 100,
    };
    store.inventoryStatuses.push(status);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 201, { status });
  }

  const inventoryStatusMatch = url.pathname.match(/^\/api\/inventory-statuses\/([^/]+)$/);
  if (inventoryStatusMatch && request.method === 'PATCH') {
    if (!canManageInventory(user)) return sendJson(response, 403, { error: '只有库存管理员及以上身份可以维护库存状态' });
    const status = store.inventoryStatuses.find((candidate) => candidate.id === decodePathSegment(inventoryStatusMatch[1]));
    if (!status) return sendJson(response, 404, { error: '库存状态不存在' });
    const input = await readJsonBody(request);
    const name = String(input.name ?? status.name).trim();
    if (!name || name.length > 30) return sendJson(response, 400, { error: '状态名称需为 1-30 个字符' });
    if (store.inventoryStatuses.some((candidate) => candidate.id !== status.id && candidate.materialId === status.materialId && candidate.name.toLowerCase() === name.toLowerCase())) {
      return sendJson(response, 409, { error: '该耗材已存在同名状态' });
    }
    const hasBalance = store.inventoryUnitBalances.some((balance) => balance.statusId === status.id);
    const nextTerminal = input.terminal === undefined ? status.terminal : input.terminal === true;
    const nextUsable = nextTerminal ? false : input.usable === undefined ? status.usable : input.usable === true;
    if (hasBalance && (nextUsable !== status.usable || nextTerminal !== status.terminal)) {
      return sendJson(response, 409, { error: '该状态仍有库存，不能改变可用性语义；请先将库存转入其他状态' });
    }
    if (input.active === false && hasBalance) return sendJson(response, 409, { error: '该状态仍有库存，不能停用；请先完成状态变更' });
    status.name = name;
    status.usable = nextUsable;
    status.terminal = nextTerminal;
    if (input.active !== undefined) status.active = input.active === true;
    if (!status.active && !statusesForMaterial(store, status.materialId).some((candidate) => candidate.id !== status.id)) {
      return sendJson(response, 409, { error: '至少需要保留一个启用中的库存状态' });
    }
    if (input.sortOrder !== undefined && Number.isInteger(Number(input.sortOrder))) status.sortOrder = Number(input.sortOrder);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { status });
  }

  if (url.pathname === '/api/inventory-anomalies' && request.method === 'GET') {
    if (!isSystemAdmin(user)) return sendJson(response, 403, { error: '只有系统管理员可以查看库存数据异常' });
    const materialId = String(url.searchParams.get('materialId') ?? '');
    if (materialId && !store.materials.some((material) => material.id === materialId)) {
      return sendJson(response, 404, { error: '耗材不存在' });
    }
    const anomalies = inventoryAnomaliesForStore(store, { materialId });
    return sendJson(response, 200, {
      anomalies,
      total: anomalies.length,
      affectedBalanceCount: anomalies.reduce((sum, anomaly) => sum + anomaly.entries.length, 0),
    });
  }

  if (url.pathname === '/api/inventory-anomalies/position/resolve' && request.method === 'POST') {
    if (!isSystemAdmin(user)) return sendJson(response, 403, { error: '只有系统管理员可以修复库存数据异常' });
    const input = await readJsonBody(request);
    const unit = store.inventoryUnits.find((candidate) => candidate.id === String(input.inventoryUnitId ?? ''));
    if (!unit) return sendJson(response, 404, { error: '库存单元不存在' });
    const material = store.materials.find((candidate) => candidate.id === unit.materialId);
    if (!material) return sendJson(response, 404, { error: '库存单元对应的耗材不存在' });
    const fromPositionCode = normalizedPositionCode(input.fromPositionCode);
    const toPositionCode = normalizedPositionCode(input.toPositionCode);
    const reason = String(input.reason ?? '').trim();
    if (!fromPositionCode) return sendJson(response, 400, { error: '原位置编号不能为空' });
    if (!toPositionCode) return sendJson(response, 400, { error: '请填写新的位置编号' });
    if (toPositionCode === fromPositionCode) return sendJson(response, 400, { error: '新位置不能与异常位置相同' });
    if (!reason || reason.length > 300) return sendJson(response, 400, { error: '请填写 1-300 个字符的修复原因' });

    const fromAccess = validateAccessSource(store, input.fromAccessScope === 'user' ? 'user' : 'shared', input.fromOwnerUserId);
    const status = store.inventoryStatuses.find((candidate) => candidate.id === String(input.fromStatusId ?? '') && candidate.materialId === material.id);
    if (!status) return sendJson(response, 409, { error: '异常明细对应的库存状态已不存在，请刷新后重试' });
    const fromIdentity = {
      inventoryUnitId: unit.id,
      statusId: status.id,
      accessScope: fromAccess.accessScope,
      ownerUserId: fromAccess.ownerUserId,
      positionCode: fromPositionCode,
    };
    const sourceBalance = store.inventoryUnitBalances.find((balance) => balanceIdentity(balance) === balanceIdentity(fromIdentity));
    if (!sourceBalance || sourceBalance.quantity < 1 || !Number.isSafeInteger(sourceBalance.quantity)) {
      return sendJson(response, 409, { error: '异常明细已变化或数量不足，请刷新后重试' });
    }
    const positionBalances = balancesForUnit(store, unit.id)
      .filter((balance) => balance.positionCode === fromPositionCode && balance.quantity > 0);
    if (positionBalances.length < 2 && sourceBalance.quantity === 1) {
      return sendJson(response, 409, { error: '该位置异常已经处理，请刷新库存明细' });
    }

    const targetIdentity = { ...fromIdentity, positionCode: toPositionCode };
    assertPositionBalance(store, targetIdentity, 1);
    upsertInventoryBalance(store, fromIdentity, -1);
    upsertInventoryBalance(store, targetIdentity, 1);
    const occurredAt = new Date().toISOString();
    const event = appendInventoryEvent(store, user, {
      materialId: material.id,
      materialName: material.name,
      inventoryUnitId: unit.id,
      inventoryUnitLabel: inventoryUnitDisplayLabel(unit, toPositionCode),
      quantity: 1,
      eventType: 'adjustment',
      fromStatusId: status.id,
      fromStatusName: status.name,
      toStatusId: status.id,
      toStatusName: status.name,
      fromAccessScope: fromAccess.accessScope,
      fromOwnerUserId: fromAccess.ownerUserId,
      fromOwnerName: fromAccess.owner?.name ?? '',
      fromPositionCode,
      toAccessScope: fromAccess.accessScope,
      toOwnerUserId: fromAccess.ownerUserId,
      toOwnerName: fromAccess.owner?.name ?? '',
      toPositionCode,
      counterparty: '旧数据异常修复',
      note: `位置异常修复：${reason}`,
      occurredAt,
    });
    unit.updatedAt = occurredAt;
    refreshTrackedMaterialQuantity(store, material);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, {
      event,
      unit: inventoryUnitPayload(store, unit),
      remainingAnomalies: inventoryAnomaliesForStore(store, { materialId: material.id }).length,
    });
  }

  if (url.pathname === '/api/inventory-units' && request.method === 'GET') {
    const materialId = String(url.searchParams.get('materialId') ?? '');
    const unitId = String(url.searchParams.get('unitId') ?? '');
    const query = String(url.searchParams.get('q') ?? '').trim().toLocaleLowerCase('zh-CN');
    const material = materialId ? store.materials.find((candidate) => candidate.id === materialId) : null;
    if (materialId && !material) return sendJson(response, 404, { error: '耗材不存在' });
    if (unitId && !store.inventoryUnits.some((unit) => unit.id === unitId)) return sendJson(response, 404, { error: '库存单元不存在，可能已被删除或不属于当前系统' });
    const selectedUnits = store.inventoryUnits
      .filter((unit) => (!materialId || unit.materialId === materialId) && (!unitId || unit.id === unitId) && (unit.active || canManageInventory(user) || unitId === unit.id));
    const units = inventoryUnitPayloads(store, selectedUnits, observedAtMs)
      .filter((unit) => !query || matchesInventorySearch(`${unit.displayLabel} ${unit.label} ${unit.positionCode} ${unit.note} ${unit.balances.map((balance) => `${balance.displayCode} ${balance.statusName} ${balance.ownerName}`).join(' ')}`, query))
      .sort((left, right) => left.displayLabel.localeCompare(right.displayLabel, 'zh-CN', { numeric: true }));
    const resolvedMaterial = material ?? (unitId ? store.materials.find((candidate) => candidate.id === units[0]?.materialId) : null);
    return sendJson(response, 200, {
      material: resolvedMaterial ?? null,
      summary: resolvedMaterial ? inventorySummary(store, resolvedMaterial.id, observedAtMs) : null,
      statuses: resolvedMaterial ? statusesForMaterial(store, resolvedMaterial.id, { includeInactive: canManageInventory(user) }) : store.inventoryStatuses.filter((status) => status.active || canManageInventory(user)),
      units,
      total: units.length,
    });
  }

  if (url.pathname === '/api/inventory-units' && request.method === 'POST') {
    const input = await readJsonBody(request);
    const material = store.materials.find((candidate) => candidate.id === String(input.materialId ?? ''));
    if (!material) return sendJson(response, 404, { error: '耗材不存在' });
    if (!material.active) return sendJson(response, 409, { error: '已归档耗材不能新增库存单元，请先恢复' });
    if (material.trackingMode !== 'tracked') return sendJson(response, 409, { error: '只有按库存单元追踪的耗材可以新增盒、批次或序列单元' });
    const unitType = ['lot', 'container', 'position'].includes(input.unitType) ? input.unitType : material.trackingMode === 'tracked' ? 'container' : 'aggregate';
    const label = String(input.label ?? '').trim();
    const positionCode = String(input.positionCode ?? '').trim();
    const note = String(input.note ?? '').trim();
    const counterparty = String(input.counterparty ?? '').trim();
    const capacity = Number(input.capacity ?? 0);
    let expiryDate;
    try { expiryDate = normalizeExpiryDate(input.expiryDate); } catch (error) { return sendJson(response, 400, { error: error.message }); }
    if (label.length > 80 || positionCode.length > 40) return sendJson(response, 400, { error: '批次或盒标签不能超过 80 个字符，位置编号不能超过 40 个字符' });
    if (unitType !== 'aggregate' && !label && !positionCode) return sendJson(response, 400, { error: '库存单元需要填写批次、盒标签或位置编号' });
    if (!Number.isFinite(capacity) || capacity < 0) return sendJson(response, 400, { error: '容量必须是大于或等于 0 的数字' });
    if (note.length > 500) return sendJson(response, 400, { error: '库存单元备注不能超过 500 个字符' });
    if (counterparty.length > 120) return sendJson(response, 400, { error: '来源不能超过 120 个字符' });
    if (store.inventoryUnits.some((unit) => unit.materialId === material.id && unit.label === label && unit.positionCode === positionCode)) return sendJson(response, 409, { error: '该耗材已存在同名库存单元' });
    const statuses = statusesForMaterial(store, material.id);
    if (!statuses.length) return sendJson(response, 409, { error: '该耗材还没有可用状态，请先配置状态' });
    const rawBalances = Array.isArray(input.balances) ? input.balances : [{ statusId: input.statusId, quantity: input.quantity, accessScope: input.accessScope, ownerUserId: input.ownerUserId, positionCode: input.balancePositionCode }];
    const statusById = new Map(statuses.map((status) => [status.id, status]));
    const balances = [];
    for (const raw of rawBalances) {
      const status = statusById.get(String(raw?.statusId ?? ''));
      const quantity = Number(raw?.quantity);
      if (!status || !Number.isFinite(quantity) || quantity <= 0) return sendJson(response, 400, { error: '库存单元的状态或数量无效' });
      const access = validateAccessTarget(store, raw?.accessScope === 'user' ? 'user' : 'shared', raw?.ownerUserId);
      if (user.role !== 'admin' && access.accessScope === 'user' && access.ownerUserId !== user.id) return sendJson(response, 403, { error: '只有系统管理员可以把自用库存登记给其他成员' });
      if (!canManageInventory(user) && status.terminal) return sendJson(response, 403, { error: '不可用状态只能由库存管理员直接入库' });
      const positionCode = normalizedPositionCode(raw?.positionCode);
      const identity = { inventoryUnitId: '', statusId: status.id, accessScope: access.accessScope, ownerUserId: access.ownerUserId, positionCode };
      if (positionCode && quantity !== 1) return sendJson(response, 400, { error: '填写位置编号时，每个位置的数量必须为 1' });
      if (positionCode && balances.some((balance) => balance.positionCode === positionCode)) return sendJson(response, 409, { error: `位置“${positionCode}”在当前库存单元中重复` });
      const existing = balances.find((balance) => balanceIdentity(balance) === balanceIdentity(identity));
      if (existing) existing.quantity = addUnitQuantity(existing.quantity, quantity);
      else balances.push({ ...identity, quantity, status, owner: access.owner });
    }
    const totalQuantity = balances.reduce((sum, balance) => addUnitQuantity(sum, balance.quantity), 0);
    if (capacity > 0 && totalQuantity > capacity) return sendJson(response, 400, { error: '库存单元数量不能超过容量' });
    const occurredAt = occurredAtFromInput(input.occurredAt);
    const now = new Date().toISOString();
    const unit = { id: randomUUID(), materialId: material.id, unitType, label, positionCode, capacity, expiryDate, note, active: true, createdAt: now, updatedAt: now };
    store.inventoryUnits.push(unit);
    for (const balance of balances) {
      upsertInventoryBalance(store, { inventoryUnitId: unit.id, statusId: balance.status.id, accessScope: balance.accessScope, ownerUserId: balance.ownerUserId, positionCode: balance.positionCode }, balance.quantity);
      const group = transactionGroupSnapshot(store, user);
      store.transactions.push({
        id: randomUUID(), type: 'in', materialId: material.id, materialName: material.name, quantity: balance.quantity, unit: material.unit,
        userId: user.id, userName: user.name, ...group, sourceType: 'manual', counterparty, note: note || '新增库存单元', occurredAt,
        ...inventoryTransactionSnapshot(store, unit, balance.status, balance.accessScope, balance.owner, balance.positionCode),
      });
    }
    refreshTrackedMaterialQuantity(store, material);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 201, { unit: inventoryUnitPayload(store, unit), material, summary: inventorySummary(store, material.id) });
  }

  const inventoryUnitOperationMatch = url.pathname.match(inventoryUnitOperationPath);
  if (inventoryUnitOperationMatch && request.method === 'POST') {
    const unitId = decodePathSegment(inventoryUnitOperationMatch[1]);
    const input = await readJsonBody(request);
    if (warehouseSyncConfig?.mode === 'terminal') {
      return registerAndQueueWorkbench(request, response, view, user, 'unit', unitId, input);
    }
    return sendJson(response, 200, await registerInventoryUnit(store, user, unitId, input));
  }

  const inventoryUnitStatusMatch = url.pathname.match(/^\/api\/inventory-units\/([^/]+)\/status$/);
  if (inventoryUnitStatusMatch && request.method === 'PATCH') {
    if (!canManageInventory(user)) return sendJson(response, 403, { error: '只有库存管理员及以上身份可以归档或恢复库存单元' });
    const unit = store.inventoryUnits.find((candidate) => candidate.id === decodePathSegment(inventoryUnitStatusMatch[1]));
    if (!unit) return sendJson(response, 404, { error: '库存单元不存在' });
    if (unit.unitType === 'aggregate') return sendJson(response, 409, { error: '按状态统计的总库存单元不能单独归档' });
    const input = await readJsonBody(request);
    const status = input.status === 'active' ? 'active' : input.status === 'archived' ? 'archived' : '';
    if (!status) return sendJson(response, 400, { error: '请选择有效的库存单元状态' });
    if (status === 'archived' && totalForUnit(store, unit.id) > 0) return sendJson(response, 409, { error: '库存单元仍有数量，清零后才能归档' });
    const material = store.materials.find((candidate) => candidate.id === unit.materialId);
    if (status === 'active' && !material?.active) return sendJson(response, 409, { error: '请先恢复对应的耗材档案' });
    unit.active = status === 'active';
    unit.updatedAt = new Date().toISOString();
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { unit: inventoryUnitPayload(store, unit) });
  }


  const inventoryEventCorrectionMatch = url.pathname.match(/^\/api\/inventory-events\/([^/]+)\/correction$/);
  if (inventoryEventCorrectionMatch && request.method === 'POST') {
    const original = store.inventoryEvents.find((event) => event.id === decodePathSegment(inventoryEventCorrectionMatch[1]));
    if (!original) return sendJson(response, 404, { error: '原始使用登记不存在' });
    if (original.userId !== user.id && user.role !== 'admin') return sendJson(response, 403, { error: '成员只能更正自己的使用登记；系统管理员可以更正全部登记' });
    if (original.eventType !== 'use' || original.correctionOfId) return sendJson(response, 409, { error: '只有原始使用登记可以更正' });
    if (store.inventoryEvents.some((event) => event.correctionOfId === original.id)) return sendJson(response, 409, { error: '这笔使用登记已经更正，不能重复操作' });
    const input = await readJsonBody(request);
    const reason = String(input.reason ?? '').trim();
    if (!reason || reason.length > 300) return sendJson(response, 400, { error: '请填写 1-300 个字符的更正原因' });
    const correction = appendInventoryEvent(store, user, {
      materialId: original.materialId,
      materialName: original.materialName,
      inventoryUnitId: original.inventoryUnitId,
      inventoryUnitLabel: original.inventoryUnitLabel,
      quantity: original.quantity,
      eventType: 'use_correction',
      fromStatusId: original.fromStatusId,
      fromStatusName: original.fromStatusName,
      toStatusId: original.toStatusId,
      toStatusName: original.toStatusName,
      fromAccessScope: original.fromAccessScope,
      fromOwnerUserId: original.fromOwnerUserId,
      fromOwnerName: original.fromOwnerName,
      fromPositionCode: original.fromPositionCode,
      toAccessScope: original.toAccessScope,
      toOwnerUserId: original.toOwnerUserId,
      toOwnerName: original.toOwnerName,
      toPositionCode: original.toPositionCode,
      counterparty: original.counterparty,
      note: `更正 ${original.id.slice(0, 8)}：${reason}`,
      correctionOfId: original.id,
      occurredAt: new Date().toISOString(),
    });
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 201, { event: correction });
  }

  const transactionCorrectionMatch = url.pathname.match(/^\/api\/transactions\/([^/]+)\/correction$/);
  if (transactionCorrectionMatch && request.method === 'POST') {
    const original = store.transactions.find((record) => record.id === decodePathSegment(transactionCorrectionMatch[1]));
    if (!original) return sendJson(response, 404, { error: '原始登记不存在' });
    if (!original.inventoryUnitId) throw new Error('Quantity correction must use the transaction repository');
    if (original.userId !== user.id && user.role !== 'admin') return sendJson(response, 403, { error: '成员只能更正自己的登记；系统管理员可以更正全部登记' });
    if (original.sourceType !== 'manual' || original.correctionOfId) return sendJson(response, 409, { error: '只有原始手工登记可以更正' });
    if (store.transactions.some((record) => record.correctionOfId === original.id)) return sendJson(response, 409, { error: '这笔登记已经更正，不能重复操作' });
    const input = parseStockCorrection(original, await readJsonBody(request));
    if (!input.ok) return sendJson(response, 400, { error: input.error });
    const { quantity, type: correctionType } = input;
    const material = store.materials.find((candidate) => candidate.id === original.materialId);
    if (!material || !material.active) return sendJson(response, 409, { error: '原耗材已归档或删除，不能在线反向更正，请联系系统管理员' });
    const occurredAt = new Date().toISOString();

    if (original.inventoryUnitId) {
      if (material.unit !== original.unit) return sendJson(response, 409, { error: '耗材单位与原登记不一致，不能自动更正，请核对实物和单位。' });
      const unit = store.inventoryUnits.find((candidate) => candidate.id === original.inventoryUnitId && candidate.active);
      const status = store.inventoryStatuses.find((candidate) => candidate.id === original.statusId && candidate.materialId === original.materialId);
      if (!unit || !status) return sendJson(response, 409, { error: '原库存单元或状态已不存在，不能自动更正' });
      const access = validateAccessSource(store, original.accessScope === 'user' ? 'user' : 'shared', original.ownerUserId);
      const identity = { inventoryUnitId: unit.id, statusId: status.id, accessScope: access.accessScope, ownerUserId: access.ownerUserId, positionCode: normalizedPositionCode(original.positionCode) };
      if (original.positionCode && quantity !== original.quantity) return sendJson(response, 409, { error: '按位置追踪的单件只能整笔更正' });
      if (correctionType === 'out') {
        const source = store.inventoryUnitBalances.find((balance) => balanceIdentity(balance) === balanceIdentity(identity));
        if (!source || source.quantity < quantity) return sendJson(response, 409, { error: '原入库库存已被后续使用或变更，当前无法自动冲销，请联系系统管理员处理' });
        if (!canUseInventoryBalance(user, source) && user.role !== 'admin') return sendJson(response, 403, { error: '该库存现已属于其他成员自用，不能自动冲销' });
        upsertInventoryBalance(store, identity, -quantity);
      } else {
        if (identity.accessScope === 'user' && identity.ownerUserId !== user.id && user.role !== 'admin') {
          return sendJson(response, 403, { error: '只有系统管理员可以通过更正把库存补回其他成员名下' });
        }
        if (identity.accessScope === 'user' && !validInventoryOwner(store, identity.ownerUserId)) {
          return sendJson(response, 409, { error: '原自用成员已停用或删除，不能自动补回其名下，请联系系统管理员按当前情况登记' });
        }
        assertUnitCapacity(store, unit, quantity);
        assertPositionBalance(store, identity, quantity);
        upsertInventoryBalance(store, identity, quantity);
      }
      refreshTrackedMaterialQuantity(store, material);
      unit.updatedAt = occurredAt;
    }

    const group = transactionGroupSnapshot(store, user);
    const correction = createStockCorrection({ id: randomUUID(), original, input, user, ...group, occurredAt });
    store.transactions.push(correction);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 201, { transaction: correction, material });
  }

  if (url.pathname === '/api/password' && request.method === 'POST') {
    if (warehouseSyncConfig?.mode === 'terminal' && !requestStorage.getStore().warehouseSync.isLocalSetupOwner(user.id)) {
      return sendJson(response, 403, { error: '请到实验室工作台修改个人密码，登记时使用同一密码。' });
    }
    const input = await readJsonBody(request);
    const currentPassword = String(input.currentPassword ?? '');
    const newPassword = String(input.newPassword ?? '');
    if (!verifyPassword(currentPassword, user)) return sendJson(response, 400, { error: '当前密码不正确' });
    if (newPassword.length < minimumPasswordLength) return sendJson(response, 400, { error: `新密码至少需要 ${minimumPasswordLength} 位` });
    if (newPassword.length > 128) return sendJson(response, 400, { error: '新密码不能超过 128 位' });
    Object.assign(user, hashPassword(newPassword));
    clearSessionsForUser(user.id, parseCookies(request.headers.cookie)[sessionCookieName]);
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { ok: true });
  }

  if (url.pathname === '/api/profile' && request.method === 'PATCH') {
    const input = await readJsonBody(request);
    const name = String(input.name ?? '').trim();
    const note = String(input.note ?? '').trim();
    if (!name || name.length > 40) return sendJson(response, 400, { error: '姓名需为 1-40 个字符' });
    if (note.length > 300) return sendJson(response, 400, { error: '成员备注不能超过 300 个字符' });
    let groupId = user.groupId;
    if (input.groupId !== undefined && String(input.groupId) !== user.groupId) {
      if (!isSystemAdmin(user)) return sendJson(response, 403, { error: '组织归属请联系系统管理员修改' });
      const group = store.groups.find((candidate) => candidate.id === String(input.groupId));
      if (!group) return sendJson(response, 400, { error: '请选择有效的组织分组' });
      groupId = group.id;
    }
    const tagIds = validatedTagIds(store, input.tagIds, user.tagIds);
    Object.assign(user, { name, note, groupId, tagIds });
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { user: publicUser(user) });
  }

  if (memberWrite || (memberActionMatch && request.method === 'POST')) {
    return handleMemberCommand(request, response, url, store, user, memberActionMatch);
  }

  if (url.pathname === '/api/owner/transfer' && request.method === 'POST') {
    if (!isOwner(user)) return sendJson(response, 403, { error: '只有系统管理员可以交接系统管理权限' });
    const input = await readJsonBody(request);
    if (!verifyPassword(String(input.currentPassword ?? ''), user)) return sendJson(response, 400, { error: '当前密码不正确' });
    const target = store.users.find((candidate) => candidate.id === input.targetUserId);
    if (!target || !target.active || !['member', 'inventory'].includes(target.role) || target.id === user.id) {
      return sendJson(response, 400, { error: '请选择另一位已启用的成员或库存管理员' });
    }
    clearSessionsForUser(target.id);
    Object.assign(user, { isOwner: false, role: 'member' });
    Object.assign(target, { isOwner: true, role: 'admin' });
    await writeStore({ operation: 'syncStore', store });
    return sendJson(response, 200, { user: publicUser(user), owner: publicUser(target) });
  }

  return sendJson(response, 404, { error: '接口不存在' });
}

async function sendStaticFile(request, response, filePath) {
  let cached = staticFileCache.get(filePath);
  if (!cached) {
    const body = await readFile(filePath);
    const extension = path.extname(filePath).toLowerCase();
    const revalidate = extension === '.html' || extension === '.webmanifest' || extension === '.ico' || path.basename(filePath) === 'sw.js';
    cached = {
      body,
      etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`,
      contentType: mimeTypes[extension] ?? 'application/octet-stream',
      cacheControl: revalidate ? 'no-cache' : 'public, max-age=31536000, immutable',
    };
    // A local rebuild changes the asset hashes referenced by HTML and the service worker.
    if (process.env.NODE_ENV === 'production' || !revalidate) staticFileCache.set(filePath, cached);
  }
  const headers = {
    'Content-Type': cached.contentType,
    'Cache-Control': cached.cacheControl,
    ETag: cached.etag,
  };
  if (fineOAuthCentralStart && cached.contentType.startsWith('text/html') && sharedPostgresRuntime?.resolveTeamSlugFromHost(request)) {
    headers['Content-Security-Policy'] = securityHeaders['Content-Security-Policy']
      .replace("form-action 'self'", "form-action 'self' https://okklab.com https://id.okkfine.com");
    headers['Referrer-Policy'] = 'strict-origin';
  }
  const status = request.headers['if-none-match'] === cached.etag ? 304 : 200;
  return sendBytes(request, response, status, cached.body, headers);
}

async function serveStatic(request, response, url) {
  let requestedPath;
  try {
    requestedPath = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(response, 400, { error: '请求路径无效' });
  }
  if (/[\u0000-\u001f\u007f]/.test(requestedPath)) {
    return sendJson(response, 400, { error: '请求路径无效' });
  }
  if (requestedPath === '/') requestedPath = '/index.html';
  const resolvedPath = path.resolve(distDir, `.${requestedPath}`);
  if (!resolvedPath.startsWith(`${distDir}${path.sep}`)) return sendJson(response, 403, { error: '禁止访问' });
  const routeName = path.relative(distDir, resolvedPath).split(path.sep)[0].toLowerCase();
  const personalPage = url.pathname === '/warehouse/' && url.search === '?mine=lab'
    && (sharedPostgresRuntime || scopedReceiver || warehouseSyncConfig?.mode === 'receiver');
  if (routeName === 'warehouse' && !personalPage && (!warehouseEnabled || !warehouseLocalRequest(request))) return sendJson(response, 404, { error: '仓库终端未启用。' });
  try {
    const info = await stat(resolvedPath);
    const filePath = info.isDirectory() ? path.join(resolvedPath, 'index.html') : resolvedPath;
    return sendStaticFile(request, response, filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return sendStaticFile(request, response, path.join(distDir, 'index.html'));
  }
}

if (scopedReceiver && (host !== '127.0.0.1' || portableMode || warehouseEnabled || environmentWarehouseSync
    || fineOAuthEnabled || mergePilot())) {
  throw new Error('分仓接收端仅限独立的本机 SQLite 试点实例。');
}
storage = await openStorage({ dataDir, createDefaultStore, normalizeStore, busyTimeoutMs: sqliteBusyTimeoutMs, warehouseBalancePilot: scopedReceiver ? 'setup' : false });
await readStore();
sharedPostgresRuntime = await openHostedRuntime({ environment: process.env, checkFineSession });
if (scopedReceiver && sharedPostgresRuntime) throw new Error('托管服务不能同时启用本机分仓接收端。');
const hostedBuild = sharedPostgresRuntime ? createBuildInfo({
  ...buildMetadata,
  deploymentMode: 'hosted',
  authMode: 'fine',
  storageMode: 'postgres',
  capabilities: { warehouseTerminal: false, backupRestore: false },
}) : null;
if (environmentWarehouseSync && (sharedPostgresRuntime || host !== '127.0.0.1'
  || (warehouseSyncConfig.mode === 'terminal' && trustProxy))) {
  throw new Error('Warehouse sync requires a dedicated loopback SQLite instance');
}
const savedWarehouseSync = storage.readView.warehouseSync.settings();
if (scopedReceiver && savedWarehouseSync) throw new Error('分仓接收端不能使用单仓配对配置。');
if (savedWarehouseSync) {
  if (sharedPostgresRuntime || fineOAuthEnabled) throw new Error('Warehouse settings require a standalone SQLite instance');
  warehouseSyncConfig = JSON.parse(savedWarehouseSync);
  if (warehouseSyncConfig.mode === 'terminal' && (trustProxy || host !== '127.0.0.1')) {
    throw new Error('Warehouse terminal requires a dedicated loopback instance');
  }
}
await withStorageMutation((view) => {
  bindWarehouseSync(view, warehouseSyncConfig);
  if (warehouseSyncConfig?.mode === 'terminal') view.warehouseSync.checkBadgeDirectory();
});
const standaloneBackup = !scopedReceiver && !warehouseSyncConfig && process.env.OPENLABSTOCK_AUTO_BACKUP === '1';
const automaticBackup = !sharedPostgresRuntime && (workspace || standaloneBackup) ? createPortableBackup({
  isActiveOwner: id => Boolean(storage.readView.readActiveUser(id)?.isOwner),
  dataDir, backupDir, enqueueMutation, canRun: () => !maintenanceMode,
}) : null;

function auditEntitySnapshot(type, value) {
  if (!value) return null;
  if (type === 'settings') return {
    appName: value.appName,
    labName: value.labName,
    customIcon: Boolean(value.brandIcon),
    alertPreferences: { ...(value.alertPreferences ?? defaultSettings.alertPreferences) },
  };
  if (type === 'group') return { id: value.id, name: value.name, isDefault: Boolean(value.isDefault) };
  if (type === 'tag') return { id: value.id, name: value.name };
  if (type === 'user') return {
    id: value.id, username: value.username, name: value.name, note: value.note ?? '', role: value.role,
    groupId: value.groupId, tagIds: value.tagIds ?? [], active: Boolean(value.active), isOwner: Boolean(value.isOwner),
  };
  if (type === 'material') return {
    id: value.id, name: value.name, category: value.category, safetyStock: value.safetyStock,
    expiryWarningDays: value.expiryWarningDays, unit: value.unit,
    spec: value.spec, trackingMode: value.trackingMode, positionCodeHelp: value.positionCodeHelp ?? '',
    usageContextHelp: value.usageContextHelp ?? '', storageLocation: value.storageLocation ?? '', materialNote: value.materialNote ?? '', active: Boolean(value.active),
  };
  if (type === 'inventory_status') return {
    id: value.id, materialId: value.materialId, code: value.code, name: value.name,
    usable: Boolean(value.usable), terminal: Boolean(value.terminal), active: Boolean(value.active), sortOrder: value.sortOrder,
  };
  if (type === 'inventory_unit') return {
    id: value.id, materialId: value.materialId, unitType: value.unitType, label: value.label,
    positionCode: value.positionCode, capacity: value.capacity, note: value.note ?? '', active: Boolean(value.active),
  };
  return auditSnapshot(value);
}

function auditEntityFromStore(store, targetType, targetId) {
  if (targetType === 'settings') return store.settings;
  if (targetType === 'group') return store.groups.find((item) => item.id === targetId);
  if (targetType === 'tag') return store.tags.find((item) => item.id === targetId);
  if (targetType === 'user') return store.users.find((item) => item.id === targetId);
  if (targetType === 'material') return store.materials.find((item) => item.id === targetId);
  if (targetType === 'inventory_status') return store.inventoryStatuses.find((item) => item.id === targetId);
  if (targetType === 'inventory_unit') return store.inventoryUnits.find((item) => item.id === targetId);
  return null;
}

function captureManagementAudit(request, url, verifiedActor) {
  const method = request.method ?? '';
  const pathName = url.pathname;
  const view = requestStorage.getStore();
  const session = !verifiedActor && getSession(request);
  const actor = verifiedActor ?? (session ? view?.readActiveUser(session.userId) : null);
  if (!actor) return null;
  const input = parsedBodies.get(request) ?? {};
  let descriptor = null;
  const match = (pattern) => pathName.match(pattern);

  if (pathName === '/api/settings' && method === 'PATCH') descriptor = { action: 'settings.update', targetType: 'settings', targetId: '1' };
  else if (pathName === '/api/groups' && method === 'POST') descriptor = { action: 'group.create', targetType: 'group' };
  else if (match(/^\/api\/groups\/([^/]+)$/) && method === 'PATCH') descriptor = { action: 'group.update', targetType: 'group', targetId: decodePathSegment(match(/^\/api\/groups\/([^/]+)$/)[1]) };
  else if (match(/^\/api\/groups\/([^/]+)$/) && method === 'DELETE') descriptor = { action: 'group.delete', targetType: 'group', targetId: decodePathSegment(match(/^\/api\/groups\/([^/]+)$/)[1]) };
  else if (pathName === '/api/tags' && method === 'POST') descriptor = { action: 'tag.create', targetType: 'tag' };
  else if (match(/^\/api\/tags\/([^/]+)$/) && method === 'PATCH') descriptor = { action: 'tag.update', targetType: 'tag', targetId: decodePathSegment(match(/^\/api\/tags\/([^/]+)$/)[1]) };
  else if (match(/^\/api\/tags\/([^/]+)$/) && method === 'DELETE') descriptor = { action: 'tag.delete', targetType: 'tag', targetId: decodePathSegment(match(/^\/api\/tags\/([^/]+)$/)[1]) };
  else if (pathName === '/api/materials' && method === 'POST') descriptor = { action: 'material.create', targetType: 'material' };
  else if (match(/^\/api\/materials\/([^/]+)$/) && method === 'PATCH') descriptor = { action: 'material.update', targetType: 'material', targetId: decodePathSegment(match(/^\/api\/materials\/([^/]+)$/)[1]) };
  else if (match(/^\/api\/materials\/([^/]+)$/) && method === 'DELETE') descriptor = { action: 'material.delete', targetType: 'material', targetId: decodePathSegment(match(/^\/api\/materials\/([^/]+)$/)[1]) };
  else if (match(/^\/api\/materials\/([^/]+)\/status$/) && method === 'PATCH') descriptor = {
    action: input.status === 'active' ? 'material.restore' : 'material.archive', targetType: 'material',
    targetId: decodePathSegment(match(/^\/api\/materials\/([^/]+)\/status$/)[1]),
  };
  else if (pathName === '/api/inventory-statuses' && method === 'POST') descriptor = { action: 'inventory_status.create', targetType: 'inventory_status' };
  else if (match(/^\/api\/inventory-statuses\/([^/]+)$/) && method === 'PATCH') descriptor = { action: 'inventory_status.update', targetType: 'inventory_status', targetId: decodePathSegment(match(/^\/api\/inventory-statuses\/([^/]+)$/)[1]) };
  else if (pathName === '/api/inventory-units' && method === 'POST') descriptor = { action: 'inventory_unit.create', targetType: 'inventory_unit' };
  else if (match(/^\/api\/inventory-units\/([^/]+)\/status$/) && method === 'PATCH') descriptor = {
    action: input.status === 'active' ? 'inventory_unit.restore' : 'inventory_unit.archive', targetType: 'inventory_unit',
    targetId: decodePathSegment(match(/^\/api\/inventory-units\/([^/]+)\/status$/)[1]),
  };
  else if (pathName === '/api/inventory-anomalies/position/resolve' && method === 'POST') descriptor = {
    action: 'inventory_anomaly.resolve', targetType: 'inventory_anomaly', targetId: String(input.inventoryUnitId ?? ''),
    specialBefore: { inventoryUnitId: input.inventoryUnitId, fromPositionCode: input.fromPositionCode, toPositionCode: input.toPositionCode },
  };
  else if (pathName === '/api/users' && method === 'POST') descriptor = { action: 'user.create', targetType: 'user' };
  else if (match(/^\/api\/users\/([^/]+)$/) && method === 'PATCH') descriptor = { action: 'user.update', targetType: 'user', targetId: decodePathSegment(match(/^\/api\/users\/([^/]+)$/)[1]) };
  else if (match(/^\/api\/users\/([^/]+)$/) && method === 'DELETE') descriptor = { action: 'user.delete', targetType: 'user', targetId: decodePathSegment(match(/^\/api\/users\/([^/]+)$/)[1]) };
  else if (match(/^\/api\/users\/([^/]+)\/reset-password$/) && method === 'POST') descriptor = { action: 'user.password_reset', targetType: 'user', targetId: decodePathSegment(match(/^\/api\/users\/([^/]+)\/reset-password$/)[1]), suppressSnapshots: true };
  else if (match(/^\/api\/users\/([^/]+)\/status$/) && method === 'PATCH') descriptor = { action: input.active ? 'user.enable' : 'user.disable', targetType: 'user', targetId: decodePathSegment(match(/^\/api\/users\/([^/]+)\/status$/)[1]) };
  else if (match(/^\/api\/users\/([^/]+)\/group$/) && method === 'PATCH') descriptor = { action: 'user.group_change', targetType: 'user', targetId: decodePathSegment(match(/^\/api\/users\/([^/]+)\/group$/)[1]) };
  else if (pathName === '/api/owner/transfer' && method === 'POST') descriptor = { action: 'owner.transfer', targetType: 'user', targetId: String(input.targetUserId ?? '') };
  else if (pathName === '/api/password' && method === 'POST') descriptor = { action: 'account.password_change', targetType: 'user', targetId: actor.id, suppressSnapshots: true };
  else if (pathName === '/api/profile' && method === 'PATCH') descriptor = { action: 'user.profile_update', targetType: 'user', targetId: actor.id };
  else if (pathName === '/api/admin/database-restore/authorize' && method === 'POST') descriptor = { action: 'database.restore_authorize', targetType: 'database', targetId: 'primary', suppressSnapshots: true };
  if (!descriptor) return null;

  const store = view.readCurrentInventoryStore();
  const beforeEntity = descriptor.targetId ? auditEntityFromStore(store, descriptor.targetType, descriptor.targetId) : null;
  return {
    ...descriptor,
    actor,
    before: descriptor.suppressSnapshots ? null : descriptor.specialBefore ?? auditEntitySnapshot(descriptor.targetType, beforeEntity),
    originalTargetName: beforeEntity?.name ?? beforeEntity?.label ?? '',
  };
}

const auditActionLabels = Object.freeze({
  'settings.update': '修改实验室与品牌设置', 'group.create': '新增组织分组', 'group.update': '修改组织分组', 'group.delete': '删除组织分组',
  'tag.create': '新增成员标签', 'tag.update': '修改成员标签', 'tag.delete': '删除成员标签',
  'material.create': '新增耗材档案', 'material.update': '修改耗材档案', 'material.archive': '归档耗材档案', 'material.restore': '恢复耗材档案', 'material.delete': '永久删除耗材档案',
  'inventory_status.create': '新增库存状态', 'inventory_status.update': '修改库存状态', 'inventory_unit.create': '新增库存单元', 'inventory_unit.archive': '归档库存单元', 'inventory_unit.restore': '恢复库存单元',
  'inventory_anomaly.resolve': '修复库存位置异常', 'user.create': '新增成员账号', 'user.update': '修改成员账号', 'user.delete': '删除成员账号',
  'user.password_reset': '重置成员密码', 'user.enable': '启用成员账号', 'user.disable': '停用成员账号', 'user.group_change': '调整成员分组', 'user.profile_update': '修改个人资料',
  'owner.transfer': '交接系统管理权限', 'account.password_change': '修改自己的密码', 'database.restore_authorize': '授权数据库恢复',
  'database.backup_download': '下载数据库备份', 'database.restore': '恢复主数据库',
  'stocktake.create': '创建盘点任务', 'stocktake.count_update': '登记盘点数量', 'stocktake.complete': '完成盘点任务', 'stocktake.cancel': '取消盘点任务',
});

async function finalizeManagementAudit(request, _url, context, payload) {
  if (!context) return;
  const responseEntity = payload.settings ?? payload.group ?? payload.tag ?? payload.material ?? payload.status ?? payload.unit ?? payload.user ?? payload.owner ?? null;
  const targetId = context.targetId || responseEntity?.id || '';
  const store = requestStorage.getStore().readCurrentInventoryStore();
  const currentEntity = targetId ? auditEntityFromStore(store, context.targetType, targetId) : null;
  const after = context.suppressSnapshots
    ? null
    : context.action === 'inventory_anomaly.resolve'
      ? { resolved: true, eventId: payload.event?.id ?? '' }
      : auditEntitySnapshot(context.targetType, currentEntity ?? responseEntity);
  const targetName = currentEntity?.name ?? currentEntity?.label ?? responseEntity?.name ?? responseEntity?.label ?? context.originalTargetName ?? '';
  const label = auditActionLabels[context.action] ?? context.action;
  await appendAuditLog(request, context.actor, {
    action: context.action,
    targetType: context.targetType,
    targetId,
    targetName,
    summary: targetName ? `${label}：${targetName}` : label,
    before: context.before,
    after,
  });
}

function hasRequestHeader(headers, name) {
  const wanted = String(name).toLowerCase();
  return Object.keys(headers ?? {}).some((candidate) => candidate.toLowerCase() === wanted);
}

function hasSharedSelector(request, url, kind) {
  if (kind === 'slug') {
    return hasRequestHeader(request?.headers, 'x-okk-team-slug')
      || url.searchParams.has('teamSlug') || url.searchParams.has('team_slug');
  }
  return hasRequestHeader(request?.headers, 'x-okk-team-id')
    || url.searchParams.has('teamId') || url.searchParams.has('team_id');
}

function sharedHostApiPath(pathname) {
  const value = String(pathname ?? '');
  if (!value.startsWith('/api/') || value.startsWith('/api/shared/')) return null;
  if (['/api/health', '/api/public-settings'].includes(value)) return null;
  if (value === '/api/admin/maintenance-status') return '/api/shared/admin/maintenance-status';
  if (value === warehouseSyncSettingsPath) return '/api/shared/warehouse-sync/settings';
  if (value === equipmentPath) return '/api/shared/equipment';
  if (value === memberBadgePath) return '/api/shared/member-badge';
  const roots = [
    '/api/bootstrap', '/api/settings', '/api/brand-icon', '/api/materials', '/api/transactions', '/api/import',
    '/api/inventory-statuses', '/api/inventory-units', '/api/inventory-events',
    '/api/inventory-anomalies', '/api/stocktakes', '/api/audit-logs',
    '/api/groups', '/api/tags', '/api/users', '/api/profile', '/api/password', '/api/local-auth', '/api/owner/transfer',
  ];
  if (!roots.some((root) => value === root || value.startsWith(`${root}/`))) return null;
  return `/api/shared${value.slice(4)}`;
}

const server = createServer(async (request, response) => {
  try {
    const url = parseRequestUrl(request);
    if (url.pathname === '/auth/fine/start' && request.method === 'GET') {
      return sendFineOAuthLogin(response, request);
    }
    if (url.pathname === '/auth/fine/callback' && request.method === 'GET') {
      return await handleFineOAuthCallback(request, response, url);
    }
    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
      return await handleFineOAuthLogout(request, response);
    }
    if (url.pathname === '/api/auth/status' && request.method === 'GET') {
      const localHostSlug = sharedPostgresRuntime?.resolveTeamSlugFromHost(request) ?? '';
      if (localHostSlug && ['lab', 'either'].includes(sharedPostgresRuntime?.localAuthMode)) {
        const localToken = cookieValue(request, sharedPostgresRuntime.localAuthCookieName);
        const status = await sharedPostgresRuntime.localAuthStatus({
          teamSlug: localHostSlug,
          token: localToken,
        });
        return sendJson(response, 200, {
          enabled: true,
          authenticated: status.authenticated || (sharedPostgresRuntime.localAuthMode === 'either' && !localToken && await hasFineSession(request)),
          user: status.user,
        });
      }
      return sendJson(response, 200, {
        enabled: fineOAuthEnabled,
        authenticated: await hasFineSession(request),
      });
    }
    const authRequest = fineOAuthBearerRequest(request);
    const hostTeamSlug = sharedPostgresRuntime?.resolveTeamSlugFromHost(authRequest) ?? '';
    if (hostTeamSlug && ['lab', 'either'].includes(sharedPostgresRuntime?.localAuthMode)
      && url.pathname === '/api/login' && request.method === 'POST') {
      const input = await readJsonBody(request);
      const attempt = loginAttemptState(request, input.username, hostTeamSlug);
      if (attempt.limited) {
        return sendJson(response, 429, { error: '登录尝试过多，请 15 分钟后再试' }, { 'Retry-After': String(attempt.retryAfterSeconds) });
      }
      const password = String(input.password ?? '');
      if (password.length > 128) {
        loginProtection.recordFailure(attempt);
        return sendJson(response, 401, { error: '账号或密码不正确' });
      }
      const result = await sharedPostgresRuntime.localLogin({
        teamSlug: hostTeamSlug,
        username: String(input.username ?? '').trim(),
        password,
        sourceIp: clientAddress(request),
        userAgent: String(request.headers['user-agent'] ?? '').slice(0, 500),
      });
      if (!result) {
        loginProtection.recordFailure(attempt);
        return sendJson(response, 401, { error: '账号或密码不正确' });
      }
      loginProtection.resetAccount(attempt);
      const maxAge = Math.max(1, Math.floor((result.expiresAt.getTime() - Date.now()) / 1000));
      return sendJson(response, 200, { user: result.user }, {
        'Set-Cookie': `${sharedPostgresRuntime.localAuthCookieName}=${result.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookieSuffix(request)}`,
      });
    }
    if (hostTeamSlug && ['lab', 'either'].includes(sharedPostgresRuntime?.localAuthMode)
      && url.pathname === '/api/logout' && request.method === 'POST') {
      if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
      const localToken = cookieValue(request, sharedPostgresRuntime.localAuthCookieName);
      await sharedPostgresRuntime.localLogout({ teamSlug: hostTeamSlug, token: localToken });
      const clearCookies = [`${sharedPostgresRuntime.localAuthCookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookieSuffix(request)}`];
      const { cookies, complete } = await endFineSession(request);
      return sendJson(response, 200, { ok: true, revocationComplete: complete }, { 'Set-Cookie': [...clearCookies, ...cookies] });
    }
    if (hostTeamSlug && url.pathname === '/api/health' && request.method === 'GET') {
      return handleApi(request, response, url);
    }
    if (hostedBuild && url.pathname === '/api/public-settings' && ['GET', 'HEAD'].includes(request.method)) {
      // Do not read SQLite settings or tenant details before sign-in.
      return sendJson(response, 200, { version: appVersion, settings: publicSettings(defaultSettings), build: hostedBuild });
    }
    const supportsHostedMigration = Boolean(hostTeamSlug) && typeof sharedPostgresRuntime?.authorizeWarehouseMigration === 'function';
    if (sharedPostgresRuntime && url.pathname === warehouseMigrationPath) {
      if (!supportsHostedMigration) {
        return sendJson(response, 404, { error: '当前服务器未启用首次迁入。' });
      }
      if (request.method !== 'POST') return sendJson(response, 405, { error: '请求方式不支持。' }, { Allow: 'POST' });
      if (url.search || hasSharedSelector(request, url, 'slug') || hasSharedSelector(request, url, 'id')) {
        return sendJson(response, 400, { error: '迁入请求不能指定团队。' });
      }
      const authorization = request.headers.authorization;
      const ticket = request.headers['x-migration-ticket'];
      if (!authorization || !ticket) return sendJson(response, 401, { error: '请提供登记机凭证和迁入授权。' });
      const grant = await sharedPostgresRuntime.authorizeWarehouseMigration({ teamSlug: hostTeamSlug, authorization, ticket });
      if (typeof grant?.commit !== 'function') return sendJson(response, 403, { error: '迁入授权无效。' });
      const snapshot = await readMigration(request);
      const receipt = await grant.commit(snapshot);
      if (receipt?.digest !== snapshot.digest) return sendJson(response, 409, { error: '未确认迁入结果，请重新核对。' });
      return sendJson(response, 200, { digest: receipt.digest }, { 'Cache-Control': 'no-store' });
    }
    if (url.pathname === warehouseLoginPath) {
      if (request.method !== 'POST') return sendJson(response, 405, { error: '请求方式不支持。' }, { Allow: 'POST' });
      if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
      const body = await readJsonBody(request);
      const attempt = loginAttemptState(request, body?.username, hostTeamSlug || 'warehouse');
      if (attempt.limited) return sendJson(response, 429, { error: '尝试次数过多，请稍后再试。' });
      const memberGrant = body?.purpose === managementPurpose ? lookupBadgeTicket(body, hostTeamSlug) : null;
      const badgeGrant = body?.purpose === badgePurpose ? lookupBadgeTicket(body, hostTeamSlug) : null;
      let identity;
      if (hostTeamSlug) {
        if (!sharedPostgresRuntime?.handleWarehouseDevice || !['lab', 'either'].includes(sharedPostgresRuntime.localAuthMode)) {
          return sendJson(response, 404, { error: '团队账号登记未启用。' });
        }
        const result = await sharedPostgresRuntime.handleWarehouseDevice({ teamSlug: hostTeamSlug,
          path: url.pathname, query: url.searchParams, headers: request.headers, body, badgeGrant, memberGrant });
        if (badgeGrant || memberGrant) return sendJson(response, result.status, result.body);
        if (![200, 401].includes(result.status)) return sendJson(response, result.status, result.body, { 'Cache-Control': 'no-store' });
        identity = result.status === 200 ? result.body : null;
      } else {
        const view = storage.readView;
        let binding = warehouseSyncConfig;
        try {
          if (scopedReceiver) binding = authorizeScopedReceiver(view, body?.deviceId, request.headers.authorization);
          else authorizeWarehouseUpload(warehouseSyncConfig, request.headers.authorization);
        } catch (error) {
          if (error.statusCode === 401) return sendJson(response, 403, { error: '登记机配对无效。' });
          throw error;
        }
        if (badgeGrant || memberGrant) {
          const result = await withStorageMutation(async write => {
            if (scopedReceiver) authorizeScopedReceiver(write, body.deviceId, request.headers.authorization);
            else authorizeWarehouseUpload(warehouseSyncConfig, request.headers.authorization);
            if (memberGrant) return pairedMemberCommand(write, request, memberGrant, body.command);
            const actor = write.readActiveUser(badgeGrant.memberId);
            requireBadgeOwner(badgeGrant, actor);
            const { code, badgeStatus } = await inventoryMemberBadge(request, write, actor, { action: 'view' });
            return { code, badgeStatus, memberId: actor.id };
          });
          return sendJson(response, 200, result);
        }
        const account = typeof body?.username === 'string' && view.readActiveUserByUsername(body.username.trim());
        identity = checkMemberLogin(binding, account, body);
      }
      if (identity && body.managementAccess === true) identity.memberTicket = issueBadgeTicket(identity, hostTeamSlug, managementPurpose);
      if (identity && body.badgeAccess === true) identity.badgeTicket = issueBadgeTicket(identity, hostTeamSlug);
      if (identity) loginProtection.resetAccount(attempt);
      else loginProtection.recordFailure(attempt);
      return sendJson(response, identity ? 200 : 401, identity ?? { error: '账号或密码不正确。' }, { 'Cache-Control': 'no-store' });
    }
    if (hostTeamSlug && [warehouseSyncBaselinePath, warehouseSyncReceivePath, warehouseSyncResolvePath].includes(url.pathname)) {
      if (!sharedPostgresRuntime?.handleWarehouseDevice) return sendJson(response, 404, { error: '仓库补传未启用。' });
      const method = url.pathname === warehouseSyncBaselinePath ? 'GET' : 'POST';
      if (request.method !== method) return sendJson(response, 405, { error: '请求方式不支持。' }, { Allow: method });
      const result = await sharedPostgresRuntime.handleWarehouseDevice({ teamSlug: hostTeamSlug,
        path: url.pathname, query: url.searchParams, headers: request.headers,
        body: method === 'POST' ? await readJsonBody(request) : {} });
      if (url.pathname === warehouseSyncBaselinePath && !supportsHostedMigration
        && (result.body?.migrationReady || result.body?.migrationAvailable)) {
        return sendJson(response, result.status, { ...result.body, migrationReady: false, migrationAvailable: false });
      }
      return sendJson(response, result.status, result.body);
    }
    const mappedSharedPath = hostTeamSlug ? sharedHostApiPath(url.pathname) : null;
    if (url.pathname.startsWith('/api/shared/') || mappedSharedPath) {
      if (!sharedPostgresRuntime) return sendJson(response, 404, { error: '共享库存入口未启用' });
      const mutatesSharedState = ['POST', 'PATCH', 'DELETE'].includes(request.method ?? '');
      if (mutatesSharedState && !allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
      const body = mutatesSharedState ? await readJsonBody(request) : {};
      const sharedUrl = mappedSharedPath ? new URL(`${mappedSharedPath}${url.search}`, url) : url;
      const migrationUnavailable = sharedUrl.pathname === '/api/shared/warehouse-sync/settings' && !supportsHostedMigration;
      if (migrationUnavailable && body?.action === 'migration-code') {
        return sendJson(response, 404, { error: '当前服务器未启用首次迁入。' });
      }
      const hasTeamId = hasSharedSelector(authRequest, sharedUrl, 'id');
      const hasTeamSlug = hasSharedSelector(authRequest, sharedUrl, 'slug');
      if (hasTeamId && hasTeamSlug) return sendJson(response, 400, { error: '团队标识只能使用一种格式' });
      const bootstrapAuthMode = url.pathname.includes('/local-auth/') ? 'fine' : undefined;
      const routedRequest = mappedSharedPath ? Object.create(authRequest) : authRequest;
      if (mappedSharedPath) routedRequest.url = `${sharedUrl.pathname}${sharedUrl.search}`;
      let result;
      if (hasTeamSlug) {
        const teamSlug = sharedPostgresRuntime.resolveTeamSlug(routedRequest, sharedUrl);
        if (hostTeamSlug && hostTeamSlug !== teamSlug) {
          return sendJson(response, 400, { error: '团队域名与请求中的团队标识不一致' });
        }
        result = await sharedPostgresRuntime.handle(routedRequest, { teamSlug, body, trustProxy, authMode: bootstrapAuthMode });
      } else if (hostTeamSlug) {
        result = await sharedPostgresRuntime.handle(routedRequest, { teamSlug: hostTeamSlug, body, trustProxy, authMode: bootstrapAuthMode });
      } else {
        result = await sharedPostgresRuntime.handle(routedRequest, {
          teamId: sharedPostgresRuntime.resolveTeamId(routedRequest, sharedUrl), body, trustProxy, authMode: bootstrapAuthMode,
        });
      }
      if (migrationUnavailable && result.body?.canMigrate) {
        return sendJson(response, result.status, { ...result.body, canMigrate: false }, result.headers);
      }
      if (sharedUrl.pathname === '/api/shared/bootstrap' && result.status === 200 && request.method === 'GET') {
        const build = withBuildCapabilities(hostedBuild, { warehouseSync: result.body.warehouseSettings === 'receiver' });
        return sendJson(response, 200, { ...result.body, version: appVersion, build }, result.headers);
      }
      if (Buffer.isBuffer(result.body)) {
        return sendBytes(request, response, result.status, result.body, result.headers);
      }
      const responseHeaders = { ...(result.headers ?? {}) };
      if (result.body?.reauthenticate === true) {
        responseHeaders['Set-Cookie'] = sharedPostgresRuntime.localAuthCookieName + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' + secureCookieSuffix(request);
      }
      return sendJson(response, result.status, result.body, responseHeaders);
    }
    if (hostTeamSlug && url.pathname.startsWith('/api/')) {
      return sendJson(response, 404, { error: '该 OKK Lab 子域只提供共享 PostgreSQL 工作台接口' });
    }
    // Health checks use the same SQLite read view as ordinary requests.
    if (maintenanceMode || !storage) {
      return sendJson(response, 503, { error: '系统正在恢复数据库，请稍后重试' }, { 'Retry-After': '5' });
    }
    if (instanceEntitlementExpired() && url.pathname !== '/api/health') {
      return sendJson(response, 402, { error: '该库存实例已到期，请联系管理员续期' }, { 'Cache-Control': 'no-store' });
    }
    if (url.pathname === '/launch' && request.method === 'GET' && workspace && warehouseLocalRequest(request)) {
      const register = canEnterWarehouse(request)
        && (url.searchParams.get('warehouse') === '1' || workspace.startupPage() === 'warehouse');
      response.writeHead(303, { ...securityHeaders, 'Cache-Control': 'no-store',
        Location: register ? '/warehouse/?handoff=1' : '/' });
      return response.end();
    }
    if (url.pathname === '/api/admin/startup' && request.method === 'POST') {
      if (!workspace || !warehouseEnabled || !warehouseLocalRequest(request)) {
        return sendJson(response, 404, { error: '仅限 Windows 本机设置。' });
      }
      if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
      const { page } = await readJsonBody(request);
      if (warehouseSettingsMode(request, getActiveReadUser(request).user) !== 'terminal') {
        return sendJson(response, 403, { error: '仅本机系统管理员可以设置启动页面。' });
      }
      workspace.setStartupPage(page);
      return sendJson(response, 200, { startupPage: page }, { 'Cache-Control': 'no-store' });
    }
    if (url.pathname === '/api/admin/backup-copy' && request.method === 'POST') {
      if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
      const { user } = getActiveReadUser(request);
      if (!user) return sendJson(response, 401, { error: '请先登录' });
      if (!isOwner(user)) return sendJson(response, 403, { error: '只有所有者可管理副本' });
      if (!automaticBackup) return sendJson(response, 404, { error: '仅限 Windows 本机账本' });
      const { action } = await readJsonBody(request);
      if (!['retry', 'protect'].includes(action) && !(workspace && ['choose', 'network', 'disable'].includes(action))) {
        return sendJson(response, 400, { error: '请选择副本操作' });
      }
      if (changingBackupFolder) return sendJson(response, 409, { error: '请先完成上一次操作' });
      changingBackupFolder = true;
      try {
        if (action === 'protect' || action === 'retry') {
          if (maintenanceMode || (action === 'protect' && (await automaticBackup.status()).running)) {
            return sendJson(response, 409, { error: '请等待当前任务完成' });
          }
          await automaticBackup.tick(true, action === 'protect');
        }
        else {
          const folder = action === 'disable' ? null : await selectBackupFolder(action === 'network');
          if (action !== 'disable' && !folder) return sendJson(response, 200, { cancelled: true });
          if (getActiveReadUser(request).user?.id !== user.id) return sendJson(response, 401, { error: '请重新登录' });
          await automaticBackup.configureCopy(folder, user.id, { offsite: action === 'network' });
        }
        return sendJson(response, 200, { ok: true });
      } catch {
        return sendJson(response, 503, { error: action === 'network' ? '请先映射异地网络驱动器，再选择其中可写的目录。' : '未能设置副本，请检查磁盘权限并重试。' });
      } finally { changingBackupFolder = false; }
    }
    if (url.pathname === '/api/admin/database-backup' && request.method === 'GET') {
      return await enqueueMutation(() => handleDatabaseBackup(request, response));
    }
    if (url.pathname === warehouseSyncSettingsPath) return await handleWarehouseSettings(request, response);
    if (scopedReceiver && url.pathname.startsWith('/api/') && !['GET', 'HEAD'].includes(request.method)
        && !([equipmentPath, '/api/transactions', '/api/warehouse-transfers'].includes(url.pathname) && request.method === 'POST')
        && !['/api/login', '/api/logout', '/api/password', memberBadgePath, warehouseSyncReceivePath, warehouseSyncResolvePath].includes(url.pathname)) {
      return sendJson(response, 409, { error: '分仓试点请从已绑定的登记机办理出入库，不能直接修改总库存。' });
    }
    if (url.pathname === mergePath && request.method === 'POST' && mergePilot()) {
      return sendJson(response, 200, await mergeTransport.receive(request, readBinaryBody), { 'Cache-Control': 'no-store' });
    }
    if (url.pathname === warehouseMigrationPath && request.method === 'POST' && !sharedPostgresRuntime) {
      return await receiveMigration(request, response);
    }
    if (url.pathname === '/api/admin/database-restore' && request.method === 'POST') {
      if (warehouseSyncConfig) return sendJson(response, 409, { error: '补传试点数据库需停止服务后按试点恢复流程处理。' });
      if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
      cleanupRestoreAuthorizations();
      const restoreToken = String(request.headers['x-openlabstock-restore-token'] ?? '');
      const authorization = restoreAuthorizations.get(restoreToken);
      if (!authorization || authorization.expiresAt <= Date.now()) return sendJson(response, 401, { error: '恢复授权已失效，请重新输入当前密码' });
      const body = await readBinaryBody(request);
      if (maintenanceMode || changingBackupFolder) return sendJson(response, 409, { error: '请等待当前恢复或副本操作完成后重试' });
      restoreAuthorizations.delete(restoreToken);
      maintenanceMode = true;
      try {
        // Drain before enqueueing: a pending automatic snapshot may itself need the writer.
        await automaticBackup?.drain();
        return await enqueueMutation(() => handleDatabaseRestore(request, response, body, authorization));
      } finally {
        maintenanceMode = !storage;
        if (response.statusCode === 200 && response.writableEnded) void automaticBackup?.tick();
      }
    }
    if (url.pathname.startsWith('/api/')) {
      const mutatesState = ['POST', 'PATCH', 'DELETE'].includes(request.method ?? '');
      if (mutatesState) {
        if (!allowsStateChange(request)) return sendJson(response, 403, { error: '请求来源不受信任' });
        if (!scopedReceiver && [warehouseSyncReceivePath, warehouseSyncResolvePath].includes(url.pathname) && request.method === 'POST') {
          authorizeWarehouseUpload(warehouseSyncConfig, request.headers.authorization);
        }
        const input = await readJsonBody(request);
        if ([terminalBadgePath, terminalMembersPath].includes(url.pathname) && request.method === 'POST' && warehouseSyncConfig?.mode === 'terminal') {
          // Do not hold the SQLite writer during a network request. Check the session again after it.
          const config = warehouseSyncConfig;
          const view = storage.readView;
          const session = getSession(request);
          if (!session) return sendJson(response, 401, { error: '请先登录工作台。' });
          if (!warehouseLocalRequest(request) || view.warehouseSync.isLocalSetupOwner(session.userId)
              || (url.pathname === terminalBadgePath && input?.memberId !== session.userId)) {
            return sendJson(response, 403, { error: '请使用本人的实验室账号登录。' });
          }
          const token = parseCookies(request.headers.cookie)[sessionCookieName];
          const actor = view.readActiveUser(session.userId);
          const result = url.pathname === terminalBadgePath
            ? await fetchTerminalBadge(token, actor, config)
            : await fetchTerminalMembers(token, actor, config, input);
          if (config !== warehouseSyncConfig || getSession(request)?.userId !== session.userId) {
            return sendJson(response, 401, { error: '请重新登录。' });
          }
          return sendJson(response, 200, result);
        }
        if (request.method === 'POST') await prepareTerminalLogin(request, url.pathname, input);
        const buffered = createBufferedResponse();
        await withStorageMutation(async write => {
          // Check inside the queue: a request arriving during the final upload
          // must not write an independent movement after an ambiguous reply.
          if (!warehouseSyncConfig && !['/api/login', '/api/logout', '/api/password'].includes(url.pathname)
              && write.warehouseSync.pendingMerge()) {
            return sendJson(buffered.response, 409, { error: '正在核对合并结果，请由本机所有者在仓库同步设置中确认后再登记。' });
          }
          if (warehouseSyncConfig?.mode === 'terminal' && !url.pathname.startsWith('/api/warehouse/')
            && !['/api/login', '/api/logout'].includes(url.pathname)
            && !(request.method === 'POST' && (url.pathname === '/api/transactions' || inventoryUnitOperationPath.test(url.pathname)
              || /^\/api\/users\/[^/]+\/reset-password$/.test(url.pathname) || url.pathname === '/api/password'))) {
            return sendJson(buffered.response, 403, { error: '请到中心库存维护档案或调整库存。登记机可登记已有物品的入库、领用与使用。' });
          }
          const auditContext = captureManagementAudit(request, url);
          await handleApi(request, buffered.response, url);
          const result = buffered.result();
          if (result.statusCode >= 200 && result.statusCode < 300) {
            await finalizeManagementAudit(request, url, auditContext, result.payload);
          }
        });
        buffered.flush(response);
      } else {
        await requestStorage.run(storage.readView, () => handleApi(request, response, url));
      }
    }
    else if (request.method === 'GET' || request.method === 'HEAD') await serveStatic(request, response, url);
    else sendJson(response, 405, { error: '请求方法不支持' });
  } catch (error) {
    if (isResponseClosedError(error)) return;
    if (!error.statusCode) console.error(error);
    if (!responseCanWrite(response)) return;
    if (isDatabaseBusy(error)) {
      return sendJson(response, 503, { error: '当前登记较多，数据库正在处理其他提交；本次操作未保存，请稍后重试' }, { 'Retry-After': '2' });
    }
    sendJson(response, error.statusCode ?? 500, { error: error.statusCode ? error.message : '服务器内部错误' });
  }
});

// Keep the public HTTP boundary explicit instead of inheriting Node defaults.
// The request timeout still allows the supported database upload limit while
// preventing a slow client from holding a connection forever.
server.requestTimeout = requestTimeoutMs;
server.headersTimeout = headersTimeoutMs;
server.keepAliveTimeout = keepAliveTimeoutMs;

const auditTargetTypes = new Set(['settings', 'group', 'tag', 'user', 'material', 'inventory_status', 'inventory_unit', 'inventory_anomaly', 'stocktake', 'database', 'warehouse_sync']);
const auditSensitiveKey = /password|passwordHash|salt|token|session|brandIcon|database|backup|body|file/i;

function auditRequestId(request) {
  if (!requestIds.has(request)) requestIds.set(request, randomUUID());
  return requestIds.get(request);
}

function auditSnapshot(value) {
  if (value == null) return null;
  if (Array.isArray(value)) return value.slice(0, 50).map(auditSnapshot);
  if (typeof value !== 'object') return typeof value === 'string' ? value.slice(0, 500) : value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (auditSensitiveKey.test(key)) return [];
    return [[key, auditSnapshot(item)]];
  }));
}

async function appendAuditLog(request, actor, { action, targetType, targetId = '', targetName = '', summary, before = null, after = null }) {
  if (!auditTargetTypes.has(targetType)) throw new Error(`Unsupported audit target type: ${targetType}`);
  const log = {
    id: randomUUID(),
    actorUserId: actor.id,
    actorName: actor.name,
    actorRole: actor.isOwner ? 'owner' : actor.role,
    action,
    targetType,
    targetId: String(targetId),
    targetName: String(targetName).slice(0, 200),
    summary: String(summary).slice(0, 500),
    before: auditSnapshot(before),
    after: auditSnapshot(after),
    sourceIp: clientAddress(request).slice(0, 100),
    requestId: auditRequestId(request),
    occurredAt: new Date().toISOString(),
  };
  await writeStore({ operation: 'auditLog', log });
  return log;
}

function standaloneAuditLog(request, actor, { action, targetType, targetId = '', targetName = '', summary, before = null, after = null }) {
  return {
    id: randomUUID(), actorUserId: actor.id, actorName: actor.name, actorRole: actor.isOwner ? 'owner' : actor.role,
    action, targetType, targetId: String(targetId), targetName: String(targetName).slice(0, 200), summary: String(summary).slice(0, 500),
    before: auditSnapshot(before), after: auditSnapshot(after), sourceIp: clientAddress(request).slice(0, 100),
    requestId: auditRequestId(request), occurredAt: new Date().toISOString(),
  };
}

function writeStandaloneAuditLog(log) {
  storage.beginWrite();
  try {
    storage.writeView.writeStore({ operation: 'auditLog', log });
    storage.commitWrite();
  } catch (error) {
    storage.rollbackWrite();
    throw error;
  }
}

function encodeAuditCursor(cursor) {
  return cursor ? Buffer.from(JSON.stringify(cursor)).toString('base64url') : '';
}

function auditPageOptions(url) {
  const pageSize = Number(url.searchParams.get('pageSize') ?? 60);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw Object.assign(new Error('每页数量需为 1-100'), { statusCode: 400 });
  const query = String(url.searchParams.get('q') ?? '').trim();
  if (query.length > 100) throw Object.assign(new Error('搜索内容不能超过 100 个字符'), { statusCode: 400 });
  const targetType = String(url.searchParams.get('type') ?? 'all');
  if (targetType !== 'all' && !auditTargetTypes.has(targetType)) throw Object.assign(new Error('审计对象类型无效'), { statusCode: 400 });
  const actorUserId = String(url.searchParams.get('actor') ?? '');
  const from = String(url.searchParams.get('from') ?? '');
  if (from && Number.isNaN(new Date(from).valueOf())) throw Object.assign(new Error('起始时间无效'), { statusCode: 400 });
  let cursor = null;
  const encodedCursor = String(url.searchParams.get('cursor') ?? '');
  if (encodedCursor) {
    try {
      const decoded = JSON.parse(Buffer.from(encodedCursor, 'base64url').toString('utf8'));
      if (!decoded?.occurredAt || !decoded?.id || Number.isNaN(new Date(decoded.occurredAt).valueOf())) throw new Error();
      cursor = { occurredAt: String(decoded.occurredAt), id: String(decoded.id) };
    } catch {
      throw Object.assign(new Error('审计分页位置无效，请重新打开记录页'), { statusCode: 400 });
    }
  }
  return { pageSize, query, targetType, actorUserId, from, cursor };
}

server.listen(port, host, () => {
  const address = server.address();
  const listeningPort = address && typeof address === 'object' ? address.port : port;
  console.log(`OpenLabStock is running at http://${host}:${listeningPort}`);
  automaticBackup?.start({ freshInstall: Boolean(workspace && process.env.INITIAL_ADMIN_PASSWORD) });
});

const warehouseScheduler = createWarehouseScheduler({
  canRun: () => !maintenanceMode,
  upload: async (view, config, head) => {
    const result = await uploadWarehouseHead(view, config,
      (...args) => withStorageMutation((write) => acknowledgeWarehouse(write, ...args)), head);
    if (result === 'unauthorized') {
      await withStorageMutation(write => config === warehouseSyncConfig && write.warehouseSync.reconcileLogins({}));
    }
    return result;
  },
  pull: createWarehousePull(withStorageMutation),
});
const warehouseSyncTimer = setInterval(() => {
  // The scheduler's canRun check happens after evaluating the view argument.
  if (maintenanceMode || !storage) return;
  warehouseScheduler.tick(storage.readView, warehouseSyncConfig);
}, 1000).unref();

let shutdownPromise;
export function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  maintenanceMode = true;
  if (warehouseSyncTimer) clearInterval(warehouseSyncTimer);
  console.log(`Received ${signal}; waiting for active requests to finish`);
  const forceExit = setTimeout(() => {
    console.error('Graceful shutdown timed out');
    process.exit(1);
  }, 15_000);
  forceExit.unref();
  shutdownPromise = new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        clearTimeout(forceExit);
        reject(error);
        return;
      }
      void (async () => {
        await automaticBackup?.stop();
        await warehouseScheduler.drain();
        try { storage.close(); } catch (closeError) { console.error(closeError); }
        try { await sharedPostgresRuntime?.close(); } catch (closeError) { console.error(closeError); }
        clearTimeout(forceExit);
        resolve();
      })().catch((closeError) => {
        clearTimeout(forceExit);
        reject(closeError);
      });
    });
  });
  return shutdownPromise;
}

function shutdownFromSignal(signal) {
  void shutdown(signal)
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Graceful shutdown failed:', error);
      process.exit(1);
    });
}

process.once('SIGTERM', () => shutdownFromSignal('SIGTERM'));
process.once('SIGINT', () => shutdownFromSignal('SIGINT'));
