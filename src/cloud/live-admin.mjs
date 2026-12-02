import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Pool } from 'pg';
import { assertExpectedNeonEndpoint } from '../core/database-target.mjs';
import { isConnectionClassError, requireActiveTenantMembership, TenantAuthorizationError, withTenantTransaction } from '../core/tenant-context.mjs';
import { listExpectedMigrationManifest } from '../adapters/neon.mjs';
import { inspectHelmianCloudDeployment } from './deployment-contract.mjs';
import { createIdentityGateway } from './identity-gateway.mjs';
import {
  ActionPolicyConflictError,
  HELMIAN_ACTION_TOOL_NAMES,
  auditActionPolicyAttempt,
  normalizeEnabledActionNames,
  readAdminActionPolicy,
  resolvePlatformActionPolicy,
  updateAdminActionPolicy,
} from './tenant-action-policy.mjs';
import { AIMFORGE_EQUIPMENT_SAFETY_TOOL_NAMES } from '../cora/aimforge-board-action.mjs';
import { buildMaestroWorkspaceSnapshot } from './maestro-workspace.mjs';
import { createEnvoyStore, normalizeEnvoyChannel } from './envoy-chat.mjs';
import { createGuardStore } from './guard-findings.mjs';
import { createEvidenceStore, handleEvidenceRoute, EVIDENCE_HANDOFFS_PATH, EVIDENCE_CHECKPOINTS_PATH, EVIDENCE_RUNS_LEDGER_PATH, EVIDENCE_LEASES_POSTURE_PATH } from './evidence.mjs';
import { handleEnvoyAblyRoute } from './envoy-ably.mjs';
import { INSTALLED_PLUGINS_PATH, installedPluginsWorkspace, listInstalledPlugins } from './installed-plugins.mjs';
import { createBridgePluginReportStore, bridgeReportPluginList } from './bridge-plugin-report.mjs';
import { createCanvasStore, handleCanvasRoute } from './workspace-canvas.mjs';
import { handleBrowserRoute } from './browser-launcher.mjs';
import { handleAgentIconRoute } from './workspace-agent-icons.mjs';
import { handleConnectorOutboundRoute } from './connector-outbound.mjs';
import { handleReleaseRoadmapRoute, RELEASE_ROADMAP_PATH } from './release-manifest.mjs';
import { createAppSessionStore } from './app-sessions.mjs';
import { createOrgInviteStore, INVITE_TOKEN } from './org-invites.mjs';
import { createCoraOrganizationConfigRepository } from '../cora/organization-config-repository.mjs';
import { createProviderUsageRepository } from '../cora/provider-usage-repository.mjs';
import { createOrganizationDatabaseRepository } from './organization-database-repository.mjs';
import { createWorkspacePreviewRepository } from '../cora/workspace-preview-repository.mjs';
import { createAgentTaskRepository } from '../cora/agent-task-repository.mjs';
import { createArtifactStudioRepository } from '../cora/artifact-studio-repository.mjs';
import { createArtifactSourceRepository } from '../cora/artifact-source-repository.mjs';
import { createArtifactScriptRepository } from '../cora/artifact-script-repository.mjs';
import { createArtifactExecutionRepository } from '../cora/artifact-execution-repository.mjs';
import { createApprovalInboxRepository } from '../cora/approval-inbox.mjs';
import { createCoraPersonalPreferencesRepository } from '../cora/personal-preferences-repository.mjs';
import { createConnectorRegistrationRepository } from '../cora/connector-registration-repository.mjs';
import { CONNECTOR_MAX_BODY_BYTES, readCommunicationConnectorStatus, verifyDiscordInteraction, verifySlackRequest } from './communication-connectors.mjs';
import { receiveInboundConnectorEvent } from './connector-gateway.mjs';
import { createWorkspaceLayoutRepository } from './workspace-layout-repository.mjs';
import { createProvenanceProfileRepository } from './provenance-profile-repository.mjs';
import { createAuditEventRepository, normalizeAuditExportQuery } from './audit-event-repository.mjs';
import { createOrganizationRoleRepository } from './organization-role-repository.mjs';
import { createTenantAttributeRulesRepository, loadTenantAttributeRules } from './tenant-attribute-rules-repository.mjs';
import { readOrganizationReadiness } from './organization-readiness.mjs';
import { buildCoraCapabilityExplorer } from './cora-capability-explorer.mjs';
import { resolvePublishedCoraSessionConfig } from '../cora/session-config-resolver.mjs';
import { buildDesktopParityManifest } from './desktop-parity.mjs';
import { createProviderConnectionRepository } from './provider-connection-repository.mjs';
import { createCloudOAuthAuthorization } from './oauth-connection-contract.mjs';
import { createEncryptedVaultAdapterFromEnv } from './database-encrypted-vault-adapter.mjs';
import { createGeminiOAuthPkce, geminiCredentialReference, resolveGeminiOAuthConfig } from './provider-oauth-config.mjs';
import { readGeminiOAuthReadiness } from './provider-oauth-readiness.mjs';
import { createWorkspaceProjectRepository } from './workspace-project-repository.mjs';
import { SLASH_COMMANDS_PATH, listSlashCommands, slashCommandsWorkspace } from './slash-commands.mjs';
import { createConsoleCommandRepository } from './console-command-repository.mjs';
import { createConsoleCommandWorker, CONSOLE_EXECUTORS } from './console-command-worker.mjs';
import { claimFirstOwner } from './owner-claim.mjs';
import { verifyClerkSessionBearer } from './signup.mjs';
import { authorizeTenantAction, persistTenantActionDecision } from './tenant-action-authorization.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pagePath = join(here, '..', '..', 'web', 'cloud-admin', 'index.html');
const scriptPath = join(here, '..', '..', 'web', 'cloud-admin', 'app.js');
const envoyClientPath = join(here, '..', '..', 'web', 'cloud-admin', 'envoy-client.mjs');
const coraConfigClientPath = join(here, '..', '..', 'web', 'cloud-admin', 'cora-config-client.mjs');

export const LIVE_ADMIN_PAGE_PATH = '/admin';
export const LIVE_ADMIN_SCRIPT_PATH = '/admin/assets/app.js';
export const LIVE_ADMIN_ENVOY_CLIENT_PATH = '/admin/assets/envoy-client.mjs';
export const LIVE_ADMIN_CORA_CONFIG_CLIENT_PATH = '/admin/assets/cora-config-client.mjs';
export const LIVE_ADMIN_LOGIN_PATH = '/admin/auth/login';
export const LIVE_APP_PAGE_PATH = '/app';
export const LIVE_ADMIN_SIGNUP_PATH = '/admin/auth/signup';
export const LIVE_ADMIN_CALLBACK_PATH = '/admin/auth/callback';
export const LIVE_ADMIN_LOGOUT_PATH = '/admin/auth/logout';
// Marketing page that finishes a sign-out on the Clerk side (see the logout
// handler): the browser step that ends the Clerk session itself.
export const LIVE_SIGN_OUT_HANDOFF_PATH = '/sign-out';
export const LIVE_ADMIN_OVERVIEW_PATH = '/api/admin/overview';
export const LIVE_ADMIN_RELEASE_PATH = '/api/admin/release';
let releaseCache = { at: 0, body: null };
export const LIVE_ADMIN_SESSION_PATH = '/api/admin/session';
export const LIVE_ADMIN_CONTROL_PATH = '/api/admin/control-surface';
export const LIVE_ADMIN_EVENTS_PATH = '/api/admin/events';
export const LIVE_ADMIN_EVENTS_EXPORT_PATH = '/api/admin/events/export';
export const LIVE_ADMIN_WORKSPACE_PATH = '/api/admin/workspace';
export const LIVE_ADMIN_WORKSPACE_MEMBERSHIPS_PATH = '/api/admin/workspace/memberships';
export const LIVE_ADMIN_WORKSPACE_SELECT_PATH = '/api/admin/workspace/select';
export const LIVE_ADMIN_ACTION_POLICY_PATH = '/api/admin/action-policy';
export const LIVE_ADMIN_ACTION_POLICY_PREVIEW_PATH = '/api/admin/action-policy/preview';
export const LIVE_ADMIN_ACTION_POLICY_CONFIRM_PATH = '/api/admin/action-policy/confirm';
export const LIVE_ADMIN_ENVOY_CHANNELS_PATH = '/api/admin/envoy/channels';
export const LIVE_APP_SESSIONS_PATH = '/api/admin/app/sessions';
export const LIVE_ADMIN_JOIN_PATH = '/admin/auth/join';
export const LIVE_JOIN_PREVIEW_PATH = '/api/admin/join/preview';
export const LIVE_INVITES_PATH = '/api/admin/organization/invites';
export const LIVE_INVITES_REVOKE_PATH = '/api/admin/organization/invites/revoke';
export const LIVE_DESKTOP_LINK_START_PATH = '/api/admin/desktop/link/start';
export const LIVE_DESKTOP_LINK_EXCHANGE_PATH = '/api/admin/desktop/link/exchange';
export const LIVE_DESKTOP_LINK_REVOKE_PATH = '/api/admin/desktop/link/revoke';
export const LIVE_APP_SESSIONS_ARCHIVE_PATH = '/api/admin/app/sessions/archive';
export const LIVE_APP_SESSION_STEPS_PATH = '/api/admin/app/sessions/steps';
export const LIVE_APP_SESSION_STEPS_UPDATE_PATH = '/api/admin/app/sessions/steps/update';
export const LIVE_ADMIN_ENVOY_MESSAGES_PATH = '/api/admin/envoy/messages';
export const LIVE_ADMIN_ENVOY_STREAM_PATH = '/api/admin/envoy/stream';
export const LIVE_GUARD_BROWSER_EVENTS_PATH = '/api/guard/browser-events';
export const LIVE_ARTIFACT_EXECUTION_RESULT_PATH = '/api/artifact-execution/result';
export const LIVE_ADMIN_GUARD_FINDINGS_PATH = '/api/admin/guard/findings';
export const LIVE_ADMIN_GUARD_ACKS_PATH = '/api/admin/guard/acks';
export const LIVE_ADMIN_MAESTRO_HANDOFFS_PATH = EVIDENCE_HANDOFFS_PATH;
export const LIVE_ADMIN_MAESTRO_CHECKPOINTS_PATH = EVIDENCE_CHECKPOINTS_PATH;
export const LIVE_ADMIN_RUNS_LEDGER_PATH = EVIDENCE_RUNS_LEDGER_PATH;
export const LIVE_ADMIN_LEASES_POSTURE_PATH = EVIDENCE_LEASES_POSTURE_PATH;
export const LIVE_ADMIN_CORA_CONFIG_PATH = '/api/admin/cora/config';
export const LIVE_ADMIN_CORA_CONFIGS_PATH = '/api/admin/cora/configs';
export const LIVE_ADMIN_CORA_TRANSITION_PATH = '/api/admin/cora/configs/transition';
export const LIVE_ADMIN_CORA_KNOWLEDGE_PATH = '/api/admin/cora/knowledge-sources';
export const LIVE_ADMIN_CORA_KNOWLEDGE_QUERY_PATH = '/api/admin/cora/knowledge/query';
export const LIVE_ADMIN_CORA_KNOWLEDGE_MANAGE_PATH = '/api/admin/cora/knowledge/manage';
export const LIVE_ADMIN_CORA_KNOWLEDGE_SOURCES_PATH = '/api/admin/cora/knowledge/sources';
export const LIVE_ADMIN_CORA_KNOWLEDGE_PACKS_PATH = '/api/admin/cora/knowledge/packs';
export const LIVE_ADMIN_CORA_KNOWLEDGE_SNIPPETS_PATH = '/api/admin/cora/knowledge/snippets';
export const LIVE_ADMIN_CORA_KNOWLEDGE_TRANSITION_PATH = '/api/admin/cora/knowledge/transition';
export const LIVE_ADMIN_CORA_USAGE_PATH = '/api/admin/cora/usage';
export const LIVE_ADMIN_CORA_PREVIEW_PATH = '/api/admin/cora/workspace/previews';
export const LIVE_ADMIN_CORA_TASKS_PATH = '/api/admin/cora/tasks';
export const LIVE_ADMIN_CORA_ARTIFACTS_PATH = '/api/admin/cora/artifacts';
export const LIVE_ADMIN_CORA_ARTIFACT_SOURCES_PATH = '/api/admin/cora/artifact-sources';
export const LIVE_ADMIN_CORA_ARTIFACT_SOURCE_LINKS_PATH = '/api/admin/cora/artifact-source-links';
export const LIVE_ADMIN_CORA_ARTIFACT_SOURCE_TRANSITION_PATH = '/api/admin/cora/artifact-sources/transition';
export const LIVE_ADMIN_CORA_ARTIFACT_SCRIPTS_PATH = '/api/admin/cora/artifact-scripts';
export const LIVE_ADMIN_CORA_ARTIFACT_EXECUTION_PATH = '/api/admin/cora/artifact-execution-requests';
export const LIVE_ADMIN_CORA_APPROVALS_PATH = '/api/admin/cora/approvals';
export const LIVE_ADMIN_CORA_CONNECTORS_PATH = '/api/admin/cora/connectors';
export const LIVE_ADMIN_PLUGINS_PATH = INSTALLED_PLUGINS_PATH;
export const LIVE_CONNECTOR_SLACK_INBOUND_PATH = '/api/connectors/slack/inbound';
export const LIVE_CONNECTOR_DISCORD_INBOUND_PATH = '/api/connectors/discord/inbound';
export const LIVE_ADMIN_CORA_PERSONAL_PREFERENCES_PATH = '/api/admin/cora/personal-preferences';
export const LIVE_ADMIN_ORGANIZATION_DATABASE_PATH = '/api/admin/control-plane/organization-database';
export const LIVE_ADMIN_WORKSPACE_LAYOUT_PATH = '/api/admin/workspace/layout-preferences';
export const LIVE_ADMIN_PROVENANCE_PROFILE_PATH = '/api/admin/provenance/profile';
export const LIVE_ADMIN_WORKSPACE_LAYOUT_RESET_PATH = '/api/admin/workspace/layout-preferences/reset';
export const LIVE_ADMIN_WORKSPACE_ROLE_DEFAULTS_PATH = '/api/admin/workspace/role-defaults';
const WORKSPACE_LAYOUT_KEYS = ['defaultEnvoyChannelId', 'density', 'panelOrder', 'visibleShelves'];
export const LIVE_ADMIN_ORGANIZATION_MEMBERSHIPS_PATH = '/api/admin/organization/memberships';
export const LIVE_ADMIN_ORGANIZATION_ROLE_PLAN_PATH = '/api/admin/organization/membership-role-plan';
export const LIVE_ADMIN_ORGANIZATION_ROLE_PATH = '/api/admin/organization/membership-role';
export const LIVE_ADMIN_ORGANIZATION_ATTRIBUTE_RULES_PATH = '/api/admin/organization/attribute-rules';
export const LIVE_ADMIN_ORGANIZATION_ATTRIBUTE_RULE_DELETE_PATH = '/api/admin/organization/attribute-rules/delete';
export const LIVE_ADMIN_ORGANIZATION_READINESS_PATH = '/api/admin/organization/readiness';
export const LIVE_ADMIN_CORA_CAPABILITIES_PATH = '/api/admin/cora/capabilities';
export const LIVE_ADMIN_DESKTOP_PARITY_PATH = '/api/admin/desktop-parity';
export const LIVE_ADMIN_PROVIDER_CONNECTIONS_PATH = '/api/admin/provider-connections';
export const LIVE_ADMIN_GEMINI_OAUTH_START_PATH = '/api/admin/provider-oauth/gemini/start';
export const LIVE_ADMIN_GEMINI_OAUTH_CALLBACK_PATH = '/api/admin/provider-oauth/gemini/callback';
export const LIVE_ADMIN_WORKSPACE_PROJECTS_PATH = '/api/admin/workspace/projects';
export const LIVE_ADMIN_WORKSPACE_ACTIVE_PROJECT_PATH = '/api/admin/workspace/active-project';
export const LIVE_ADMIN_WORKSPACE_REPO_BINDINGS_PATH = '/api/admin/workspace/repo-bindings';
export const LIVE_ADMIN_CONSOLE_COMMANDS_PATH = '/api/admin/workspace/console/commands';

const MAX_ADMIN_BODY_BYTES = 16 * 1024;
// The ONE route with a larger body budget: POST /api/admin/envoy/messages,
// whose allowlisted payload can carry file attachments inline in message
// metadata (base64 bytes; bounded per file and in total by
// normalizeMessageMetadata in src/cloud/envoy-agents.mjs — 256 KB per
// file, 512 KB per message). Every other admin route keeps the 16 KB cap.
const ENVOY_MESSAGE_MAX_BODY_BYTES = 1024 * 1024;
const MAX_PENDING_PREVIEWS = 256;
const PREVIEW_TTL_MS = 5 * 60 * 1000;
const MAX_ENVOY_STREAM_MS = 30 * 60 * 1000;

const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': "default-src 'none'; base-uri 'none'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; script-src 'self'; style-src 'unsafe-inline'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
});

export function shouldMountLiveAdmin(env = process.env) {
  const cloud = ['staging', 'production'].includes(String(env.HELMION_CLOUD_ENVIRONMENT ?? '').trim().toLowerCase());
  const configured = [env.HELMION_ADMIN_ISSUER, env.HELMION_ADMIN_CLIENT_ID, env.HELMION_ADMIN_REDIRECT_URI]
    .some((value) => String(value ?? '').trim());
  return cloud || configured;
}

function send(response, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extra });
  response.end(body);
}

function cookieValue(request, name) {
  const cookies = String(request.headers.cookie ?? '').split(';').map((part) => part.trim());
  const prefix = `${name}=`;
  return cookies.find((part) => part.startsWith(prefix))?.slice(prefix.length) ?? '';
}

export const APP_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function cookieOptions(path) {
  return `Path=${path}; HttpOnly; Secure; SameSite=Lax`;
}

function oauthCookie(name, value, maxAge = 600) {
  return `${name}=${value}; Max-Age=${maxAge}; ${cookieOptions('/api/admin/provider-oauth')}`;
}

// Workspace switching, server selection leg (WS-SWITCH-DESIGN piece 1):
// a signed-in person may present the workspace they want to work in —
// the `helmian_tenant` cookie the select endpoint sets, or the
// `x-helmian-tenant` header for clients that present it per request.
// The presented value is only ever a NAME: tenant resolution matches it
// against the person's own active memberships, so a selection can never
// grant a workspace the person does not already belong to, and an
// absent, malformed, or non-member selection resolves exactly as no
// selection did before (the earliest-created membership). The cookie
// value is HMAC-signed with the same secret that seals admin sessions;
// a tampered value fails verification and is treated as absent. Where
// no session secret is configured — the single-process mode whose
// sessions are themselves opaque in-memory ids — the plain tenant id
// is the cookie value, mirroring that fallback.
export const TENANT_SELECTION_COOKIE = 'helmian_tenant';
export const TENANT_SELECTION_HEADER = 'x-helmian-tenant';

function tenantSelectionSecret(env) {
  return String(env.HELMION_ADMIN_SESSION_SECRET ?? '');
}

function signTenantSelection(tenantId, secret) {
  if (!secret) return tenantId;
  const mac = createHmac('sha256', secret).update(`helmian_tenant:${tenantId}`).digest('base64url');
  return `${tenantId}.${mac}`;
}

function readTenantSelectionCookie(request, secret) {
  const raw = cookieValue(request, TENANT_SELECTION_COOKIE).trim();
  if (!raw || raw.length > 512) return null;
  if (!secret) return raw;
  const cut = raw.lastIndexOf('.');
  if (cut <= 0) return null;
  const tenantId = raw.slice(0, cut);
  const presented = Buffer.from(raw.slice(cut + 1), 'utf8');
  const expected = Buffer.from(createHmac('sha256', secret).update(`helmian_tenant:${tenantId}`).digest('base64url'), 'utf8');
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
  return tenantId;
}

function presentedTenantSelection(request, env) {
  // An explicit per-request header wins over the stored cookie; a
  // malformed header is a malformed selection (fallback), never a
  // silent pass to the cookie.
  const header = String(request.headers[TENANT_SELECTION_HEADER] ?? '').trim();
  if (header) return header.length <= 128 ? header : null;
  return readTenantSelectionCookie(request, tenantSelectionSecret(env));
}

function requestOrigin(request, env) {
  const configured = String(env.HELMION_ADMIN_ORIGIN ?? '').trim();
  if (configured) {
    try { return new URL(configured).origin; } catch { return null; }
  }
  const protocol = String(request.headers['x-forwarded-proto'] ?? 'http').split(',')[0].trim().toLowerCase() || 'http';
  try { return new URL(`${protocol}://${request.headers.host ?? 'localhost'}`).origin; } catch { return null; }
}

function originAllowed(request, env) {
  const presented = String(request.headers.origin ?? '').trim();
  if (!presented) return true;
  if (presented === 'null') return false;
  try { return new URL(presented).origin === requestOrigin(request, env); } catch { return false; }
}

function policyEtag(version) {
  return `\"helmion-action-policy-v${version}\"`;
}

function expectedVersion(request) {
  const match = /^"helmion-action-policy-v([0-9]+)"$/u.exec(String(request.headers['if-match'] ?? ''));
  if (!match) throw Object.assign(new Error('A current action-policy If-Match header is required'), { status: 428, code: 'ACTION_POLICY_PRECONDITION_REQUIRED' });
  const version = Number(match[1]);
  if (!Number.isSafeInteger(version)) throw Object.assign(new Error('Action-policy If-Match header is invalid'), { status: 400, code: 'ACTION_POLICY_INPUT_INVALID' });
  return version;
}

async function readJsonObject(request, maxBytes = MAX_ADMIN_BODY_BYTES) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(String(request.headers['content-type'] ?? '').trim())) {
    throw Object.assign(new Error('application/json is required'), { status: 415, code: 'ACTION_POLICY_MEDIA_TYPE_REQUIRED' });
  }
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw Object.assign(new Error('Request body is too large'), { status: 413, code: 'ACTION_POLICY_BODY_TOO_LARGE' });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('Request body is too large'), { status: 413, code: 'ACTION_POLICY_BODY_TOO_LARGE' });
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks, total).toString('utf8')); }
  catch { throw Object.assign(new Error('Request body is not valid JSON'), { status: 400, code: 'ACTION_POLICY_INPUT_INVALID' }); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Request body must be an object'), { status: 400, code: 'ACTION_POLICY_INPUT_INVALID' });
  }
  return value;
}

async function readRawBody(request, maxBytes = CONNECTOR_MAX_BODY_BYTES) {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) throw Object.assign(new Error('connector body is too large'), { status: 413 });
  const chunks = []; let total = 0;
  for await (const chunk of request) { total += chunk.length; if (total > maxBytes) throw Object.assign(new Error('connector body is too large'), { status: 413 }); chunks.push(chunk); }
  return Buffer.concat(chunks, total).toString('utf8');
}

function exactKeys(value, keys) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw Object.assign(new Error('Request body has unexpected fields'), { status: 400, code: 'ACTION_POLICY_INPUT_INVALID' });
  }
}

export async function createLiveHelmianCloudAdminHandler({
  env = process.env,
  fetchImpl = fetch,
  pool: suppliedPool = null,
  identity: suppliedIdentity = null,
  verifyClerkBearer: suppliedVerifyClerkBearer = null,
  page: suppliedPage = null,
  script: suppliedScript = null,
  envoyClientScript: suppliedEnvoyClientScript = null,
  coraConfigClientScript: suppliedCoraConfigClientScript = null,
  expectedMigrations: suppliedMigrations = null,
  coraConfigRepository: suppliedCoraConfigRepository = null,
  providerUsageRepository: suppliedProviderUsageRepository = null,
  workspacePreviewRepository: suppliedWorkspacePreviewRepository = null,
  agentTaskRepository: suppliedAgentTaskRepository = null,
  artifactStudioRepository: suppliedArtifactStudioRepository = null,
  artifactSourceRepository: suppliedArtifactSourceRepository = null,
  artifactScriptRepository: suppliedArtifactScriptRepository = null,
  artifactExecutionRepository: suppliedArtifactExecutionRepository = null,
  approvalInboxRepository: suppliedApprovalInboxRepository = null,
  connectorRegistrationRepository: suppliedConnectorRegistrationRepository = null,
  pluginLister: suppliedPluginLister = null,
  connectorSecretResolver = null,
  connectorResolveUser = null,
  connectorResolveChannel = null,
  personalPreferencesRepository: suppliedPersonalPreferencesRepository = null,
  organizationDatabaseRepository: suppliedOrganizationDatabaseRepository = null,
  workspaceLayoutRepository: suppliedWorkspaceLayoutRepository = null,
  provenanceProfileRepository: suppliedProvenanceProfileRepository = null,
  auditEventRepository: suppliedAuditEventRepository = null,
  organizationRoleRepository: suppliedOrganizationRoleRepository = null,
  tenantAttributeRulesRepository: suppliedTenantAttributeRulesRepository = null,
  providerConnectionRepository: suppliedProviderConnectionRepository = null,
  providerVaultAdapter: suppliedProviderVaultAdapter = null,
  workspaceProjectRepository: suppliedWorkspaceProjectRepository = null,
  consoleCommandRepository: suppliedConsoleCommandRepository = null,
  commandLister: suppliedCommandLister = null,
  evidenceStore: suppliedEvidenceStore = null,
  canvasStore: suppliedCanvasStore = null,
  envoyStore: suppliedEnvoyStore = null,
  appSessionStore: suppliedAppSessionStore = null,
  orgInviteStore: suppliedOrgInviteStore = null,
  envoyStreamIntervalMs = 1000,
  envoyStreamMaxMs = MAX_ENVOY_STREAM_MS,
  logger = () => {},
} = {}) {
  const connectionString = String(env.HELMION_DATABASE_URL ?? '').trim();
  const expectedEndpointId = String(env.HELMION_EXPECTED_ENDPOINT_ID ?? '').trim();
  if (!connectionString || !expectedEndpointId) throw new Error('Live admin requires HELMION_DATABASE_URL and HELMION_EXPECTED_ENDPOINT_ID');
  assertExpectedNeonEndpoint(connectionString, expectedEndpointId);
  const identity = suppliedIdentity ?? createIdentityGateway({ env, fetchImpl });
  const verifyClerkBearer = suppliedVerifyClerkBearer ?? verifyClerkSessionBearer;
  const page = suppliedPage ?? await readFile(pagePath, 'utf8');
  const script = suppliedScript ?? await readFile(scriptPath, 'utf8');
  const envoyClientScript = suppliedEnvoyClientScript ?? await readFile(envoyClientPath, 'utf8');
  const coraConfigClientScript = suppliedCoraConfigClientScript ?? await readFile(coraConfigClientPath, 'utf8');
  const expectedMigrations = suppliedMigrations ?? await listExpectedMigrationManifest();
  const ownsPool = !suppliedPool;
  const pool = suppliedPool ?? new Pool({ connectionString, ssl: connectionString.includes('sslmode=disable') ? false : undefined, max: 5, connectionTimeoutMillis: 5_000, query_timeout: 15_000, statement_timeout: 15_000 });
  const envoy = suppliedEnvoyStore ?? createEnvoyStore(pool);
  const guard = createGuardStore(pool);
  const evidence = suppliedEvidenceStore ?? createEvidenceStore(pool);
  const canvas = suppliedCanvasStore ?? createCanvasStore(pool);
  const appSessions = suppliedAppSessionStore ?? createAppSessionStore(pool);
  const invites = suppliedOrgInviteStore ?? createOrgInviteStore(pool);
  const coraConfig = suppliedCoraConfigRepository ?? createCoraOrganizationConfigRepository(pool);
  const providerUsage = suppliedProviderUsageRepository ?? createProviderUsageRepository(pool);
  const workspacePreviews = suppliedWorkspacePreviewRepository ?? createWorkspacePreviewRepository(pool);
  const agentTasks = suppliedAgentTaskRepository ?? createAgentTaskRepository(pool);
  const artifacts = suppliedArtifactStudioRepository ?? createArtifactStudioRepository(pool);
  const artifactSources = suppliedArtifactSourceRepository ?? createArtifactSourceRepository(pool);
  const artifactScripts = suppliedArtifactScriptRepository ?? createArtifactScriptRepository(pool);
  const artifactExecution = suppliedArtifactExecutionRepository ?? createArtifactExecutionRepository(pool);
  const approvals = suppliedApprovalInboxRepository ?? createApprovalInboxRepository(pool);
  const connectorRegistrations = suppliedConnectorRegistrationRepository ?? createConnectorRegistrationRepository(pool);
  // The composer's plugin list: the tenant's stored bridge report
  // when one exists (M3 G7, bridge-plugin-report.mjs — the same
  // preference the plugin-library delegate applies, so both
  // deployments of this path agree), its age riding as bridgeReport;
  // otherwise the enabled plugins of the workspace this process
  // serves, read through the install ledger's gate — never a second,
  // ungated view of what is installed (installed-plugins.mjs).
  const pluginLister = suppliedPluginLister ?? (async (actor) => {
    const tenantId = actor?.tenantId;
    if (tenantId) {
      const fromReport = await bridgeReportPluginList(createBridgePluginReportStore(pool), tenantId).catch(() => null);
      if (fromReport) return fromReport;
    }
    return listInstalledPlugins({ workspace: installedPluginsWorkspace(env) });
  });
  const personalPreferences = suppliedPersonalPreferencesRepository ?? createCoraPersonalPreferencesRepository(pool);
  const organizationDatabase = suppliedOrganizationDatabaseRepository ?? createOrganizationDatabaseRepository(pool);
  const workspaceLayout = suppliedWorkspaceLayoutRepository ?? createWorkspaceLayoutRepository(pool);
  const provenanceProfile = suppliedProvenanceProfileRepository ?? createProvenanceProfileRepository(pool);
  const auditEvents = suppliedAuditEventRepository ?? createAuditEventRepository(pool, { attributeRulesProvider: (client, tenantId) => loadTenantAttributeRules(client, tenantId) });
  const tenantAttributeRules = suppliedTenantAttributeRulesRepository ?? createTenantAttributeRulesRepository(pool);
  const organizationRoles = suppliedOrganizationRoleRepository ?? createOrganizationRoleRepository(pool);
  const providerVaultAdapter = suppliedProviderVaultAdapter ?? createEncryptedVaultAdapterFromEnv({ pool, env });
  const providerConnections = suppliedProviderConnectionRepository ?? createProviderConnectionRepository(pool, { fetchImpl, vaultAdapter: providerVaultAdapter ?? undefined });
  const workspaceProjects = suppliedWorkspaceProjectRepository ?? createWorkspaceProjectRepository(pool);
  const consoleCommands = suppliedConsoleCommandRepository ?? createConsoleCommandRepository(pool);
  // The composer's "/" menu list: the slash commands of the workspace
  // this process serves, read through the same discovery the bridge
  // turn expands with (slash-commands.mjs).
  const commandLister = suppliedCommandLister ?? (async () => listSlashCommands({ workspace: slashCommandsWorkspace(env) }));
  const resolveConnectorSecret = connectorSecretResolver;
  const sessionIdentity = (request) => identity.getSession(cookieValue(request, 'helmion_admin_session'));
  const pendingPreviews = new Map();
  const streamIntervalMs = Math.max(250, Number(envoyStreamIntervalMs));
  const streamMaxMs = Math.max(streamIntervalMs, Number(envoyStreamMaxMs));
  const prunePreviews = () => {
    const now = Date.now();
    for (const [id, preview] of pendingPreviews) if (preview.expiresAt <= now) pendingPreviews.delete(id);
  };
  const noteAttempt = (event, outcome, detail = null) => {
    try {
      logger({
        level: outcome === 'allowed' ? 'info' : 'warn',
        event,
        outcome,
        ...(detail ? { detail } : {}),
      });
    } catch {
      // Logs are evidence, not authority.
    }
  };

  async function deriveAdminActor(request) {
    const claimed = sessionIdentity(request);
    if (!claimed?.subject) throw Object.assign(new Error('Admin identity required'), { status: 403 });
    const client = await pool.connect();
    try {
      const membership = await client.query(
        `select tenant_id, role from helmion.tenant_memberships
         where subject=$1 and active and role in ('owner','admin')
         order by created_at asc, tenant_id asc`,
        [claimed.subject],
      );
      if (membership.rowCount === 0) throw Object.assign(new Error('Admin tenant membership required'), { status: 403 });
      // Workspace selection, piece 1b: the same presented selection the
      // member leg honours (deriveTenantActor), resolved only against
      // the admin rows just read — a selection naming a workspace where
      // the person holds no owner/admin role is not among them and
      // never grants it. Every request reaching this deriver arrived on
      // the cookie session, so no leg guard is needed here.
      const selectedTenantId = presentedTenantSelection(request, env);
      if (selectedTenantId) {
        const picked = membership.rows.find((row) => row.tenant_id === selectedTenantId);
        if (picked) return { subject: claimed.subject, tenantId: picked.tenant_id, role: picked.role };
      }
      // No selection, or one naming no admin workspace of theirs.
      // Duplicate active memberships within ONE tenant can exist
      // (signups that raced before creation took a per-subject advisory
      // lock), so a single admin tenant still picks deterministically —
      // the earliest-created row, exactly as before. But a subject
      // holding owner/admin roles in two or more tenants has no
      // unambiguous console: landing them silently in the
      // earliest-created workspace is the failure the clm placeholder
      // ("denied until a server-bound picker exists") guards, so that
      // case refuses with the same 403 until the person presents a
      // selection naming one of their admin workspaces.
      const adminTenants = new Set(membership.rows.map((row) => row.tenant_id));
      if (adminTenants.size > 1) throw Object.assign(new Error('Admin workspace selection required'), { status: 403 });
      const role = membership.rows[0].role;
      if (!['owner', 'admin'].includes(role)) throw Object.assign(new Error('Admin tenant membership required'), { status: 403 });
      return { subject: claimed.subject, tenantId: membership.rows[0].tenant_id, role };
    } finally { client.release(); }
  }

  // Device tokens: Envoy only.
  const bearerToken = (request) => { const h = String(request.headers?.authorization ?? ''); return h.startsWith('Bearer ') ? h.slice(7).trim() : ''; };
  const isEnvoyPath = (request) => new URL(request.url, 'http://local').pathname.startsWith('/api/admin/envoy/');
  // The two Envoy reads the Herald Team feed makes (channels list, message
  // list). Only these GETs get the Clerk Bearer leg below — nothing else.
  const isEnvoyFeedReadPath = (request) => {
    if (request.method !== 'GET') return false;
    const { pathname } = new URL(request.url, 'http://local');
    return pathname === LIVE_ADMIN_ENVOY_CHANNELS_PATH || pathname === LIVE_ADMIN_ENVOY_MESSAGES_PATH;
  };
  async function deriveTenantActor(request) {
    let claimed = sessionIdentity(request);
    // Workspace selection applies to the member-session leg only. Note
    // that this request arrived on it before the desktop-link and
    // Clerk-bearer legs below replace `claimed`: a device token takes
    // its tenant from its desktop link and a phone's feed reads keep
    // the plain membership pick — neither ever sees a selection.
    const viaMemberSession = Boolean(claimed?.subject);
    if (!claimed?.subject && isEnvoyPath(request) && bearerToken(request)) {
      const desktop = await invites.desktopIdentity(bearerToken(request)).catch(() => null);
      if (desktop) claimed = { subject: desktop.subject, viaDeviceToken: true, deviceTenantId: desktop.tenantId };
    }
    // Herald shell leg, following the guard-pc-approvals precedent: a phone
    // signed in only through /herald holds a Clerk session Bearer and no
    // /app admin session cookie, so the cookie-only check above 403s its
    // Team feed reads. The feed's two GET routes accept the Bearer, verified
    // exactly the way pc-approvals verifies it; the membership resolution
    // below is unchanged, so a verified subject with no active membership
    // still refuses, and a request with neither identity still refuses.
    // Writes keep requiring the cookie session or a device token.
    if (!claimed?.subject && isEnvoyFeedReadPath(request) && bearerToken(request)) {
      const clerkIdentity = await verifyClerkBearer(bearerToken(request), env).catch(() => null);
      if (clerkIdentity?.subject) claimed = { subject: clerkIdentity.subject, viaClerkBearer: true };
    }
    if (!claimed?.subject) throw Object.assign(new Error('Identity required'), { status: 403 });
    const client = await pool.connect();
    let failure = null;
    try {
      // A device token's authority is its desktop link: the link was
      // minted inside one tenant by a member of it, and revoking the
      // link kills the token — so a device actor takes its tenant from
      // the link (the same authority the Guard browser-event and
      // artifact-result ingests already use), with the subject's
      // active membership in THAT tenant as the guard. Resolving a
      // device by the subject's earliest membership instead sent it to
      // whatever workspace the subject joined first: a bridge paired
      // under the platform tenant could never claim its real
      // workspace's profile-sync jobs. Member sessions keep the
      // earliest-created pick below, unless the person has selected
      // one of their own workspaces (workspace switching, piece 1).
      const membership = claimed.viaDeviceToken === true && claimed.deviceTenantId
        ? await client.query(
          `select tenant_id, role, job_title from helmion.tenant_memberships where subject=$1 and tenant_id=$2 and active`,
          [claimed.subject, claimed.deviceTenantId],
        )
        : await client.query(
          `select tenant_id, role, job_title from helmion.tenant_memberships where subject=$1 and active order by created_at asc, tenant_id asc`,
          [claimed.subject],
        );
      // Duplicate active memberships can exist (signups that raced before
      // creation took a per-subject advisory lock). Refusing them locked
      // the account out of its own workspace forever, so resolution picks
      // deterministically instead: the earliest-created membership — the
      // same pick signup's checks make. Only zero memberships refuses.
      if (membership.rowCount === 0) throw Object.assign(new Error('Exactly one active organization membership is required'), { status: 403 });
      let picked = membership.rows[0];
      if (viaMemberSession) {
        // The selection picks among the rows just read — the person's
        // own active memberships, nothing else — so a selection naming
        // a workspace the person does not belong to is simply not
        // among them and the earliest-created row stands.
        const selectedTenantId = presentedTenantSelection(request, env);
        if (selectedTenantId) picked = membership.rows.find((row) => row.tenant_id === selectedTenantId) ?? picked;
      }
      const actor = { subject: claimed.subject, tenantId: picked.tenant_id, role: picked.role, jobTitle: picked.job_title ?? null, attributes: { jobTitle: picked.job_title ?? null } };
      if (claimed.viaDeviceToken === true) actor.viaDeviceToken = true;
      return actor;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      // This resolver runs outside any transaction, so nothing ever
      // clears a bad client it returns: released plain after a
      // connection-class failure (a dead connection, or one still
      // sitting in an aborted transaction — 25P02), the client goes
      // back into the pool as-is and fails the next member's read
      // the same way. Releasing with the error makes pg discard it.
      client.release(failure && isConnectionClassError(failure) ? failure : undefined);
    }
  }

  async function activeTenantActor(request) {
    // The member session read is two pooled reads (the resolver,
    // then the tenant transaction). A connection-class failure on
    // either — a pooled client still sitting in an aborted
    // transaction (25P02), a pooler-killed connection, a checkout
    // that timed out behind the shared pool — fails the read for a
    // member in good standing, and the client renders the resulting
    // 503 exactly like a membership refusal. The failed attempt
    // discards its bad client (the release-with-error in
    // deriveTenantActor and withTenantTransaction), so one retry
    // separates a poisoned pool slot from a real database failure.
    // Authorization errors are answers, not faults, and are never
    // retried.
    for (let attempt = 0; ; attempt += 1) {
      try {
        const actor = await deriveTenantActor(request);
        const context = { tenantId: actor.tenantId, actorSubject: actor.subject, actorRole: actor.role, sessionId: randomUUID(), requestId: randomUUID() };
        await withTenantTransaction(pool, context, async (client) => { await requireActiveTenantMembership(client, context); return {}; });
        return { ...actor, sessionId: context.sessionId, requestId: context.requestId };
      } catch (error) {
        if (attempt >= 1 || !isConnectionClassError(error)) throw error;
      }
    }
  }

  async function streamEnvoyMessages(request, response, initialActor, channelId, afterId) {
    let cursor = afterId || null;
    const initialResult = await envoy.listMessages(initialActor, channelId, 100, cursor);
    let closed = false;
    let timer = null;
    let expiryTimer = null;
    const close = () => { closed = true; if (timer) clearTimeout(timer); if (expiryTimer) clearTimeout(expiryTimer); };
    request.once?.('close', close);
    response.once?.('close', close);
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-cache, max-age=0, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...SECURITY_HEADERS,
    });
    response.write('retry: 3000\n\n');
    const writeEvent = (event, data, id = null) => {
      if (closed) return;
      if (id != null) response.write(`id: ${id}\n`);
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    expiryTimer = setTimeout(() => {
      if (closed) return;
      writeEvent('envoy_error', { code: 'ENVOY_STREAM_ROTATE', retryable: true });
      close();
      response.end();
    }, streamMaxMs);
    const tick = async (actor, suppliedResult = null) => {
      if (closed) return;
      try {
        const result = suppliedResult ?? await envoy.listMessages(actor, channelId, 100, cursor);
        for (const message of result.messages ?? []) {
          cursor = message.id;
          writeEvent('message', message, message.id);
        }
        if (!result.messages?.length) writeEvent('ready', { status: 'connected', cursor });
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError || /membership|Organization|channel/u.test(error?.message ?? '');
        writeEvent('envoy_error', { code: denied ? 'ENVOY_MEMBERSHIP_REVOKED' : 'ENVOY_STREAM_UNAVAILABLE', retryable: !denied });
        close();
        response.end();
        return;
      }
      if (closed) return;
      timer = setTimeout(async () => {
        try {
          const actor = await activeTenantActor(request);
          await tick(actor);
        } catch (error) {
          writeEvent('envoy_error', { code: 'ENVOY_MEMBERSHIP_REVOKED', retryable: false });
          close();
          response.end();
        }
      }, streamIntervalMs);
    };
    await tick(initialActor, initialResult);
  }

  function actorContext(actor) {
    if (!actor?.tenantId || !['owner', 'admin'].includes(actor.role)) throw Object.assign(new Error('Admin tenant membership required'), { status: 403 });
    return { tenantId: actor.tenantId, actorSubject: actor.subject, actorRole: actor.role, sessionId: randomUUID(), requestId: randomUUID() };
  }

  async function activeActor(request) {
    const actor = await deriveAdminActor(request);
    const context = actorContext(actor);
    await withTenantTransaction(pool, context, async (client) => {
      await requireActiveTenantMembership(client, context);
      return {};
    });
    // Actor ids.
    return { ...actor, sessionId: context.sessionId, requestId: context.requestId };
  }

  async function controlSurface(actor) {
    // The action policy is platform-global state stored under the synthetic
    // platform tenant; read it through the system resolver. The admin reader
    // (readAdminActionPolicy) demands the CALLER belong to that tenant, which
    // no real organization membership can satisfy — it 403'd this surface
    // for every actual owner/admin.
    const actionPolicy = await resolvePlatformActionPolicy(pool);
    const context = actorContext(actor);
    return withTenantTransaction(pool, context, async (client) => {
      await requireActiveTenantMembership(client, context);
      const [tenant, audit, outbox, migrationTable] = await Promise.all([
        client.query('select tenant_id, display_name from helmion.tenants where tenant_id=$1', [context.tenantId]),
        client.query('select count(*)::integer as count from helmion.audit_events where tenant_id=$1', [context.tenantId]),
        client.query('select count(*)::integer as count from helmion.audit_outbox where tenant_id=$1 and delivered_at is null', [context.tenantId]),
        client.query("select to_regclass('helmion.schema_migrations') as migration_table"),
      ]);
      const applied = migrationTable.rows[0]?.migration_table
        ? await client.query('select version, name, checksum from helmion.schema_migrations order by version')
        : { rows: [] };
      if (tenant.rowCount !== 1) throw Object.assign(new Error('Tenant was not found'), { status: 404 });
      const deployment = inspectHelmianCloudDeployment(env);
      const appliedByVersion = new Map(applied.rows.map((row) => [row.version, row]));
      const migrationStates = expectedMigrations.map((migration) => {
        const row = appliedByVersion.get(migration.version);
        return !row ? 'pending' : row.name === migration.name && row.checksum === migration.checksum ? 'applied' : 'mismatch';
      });
      const expectedVersions = new Set(expectedMigrations.map((migration) => migration.version));
      const unexpectedCount = applied.rows.filter((row) => !expectedVersions.has(row.version)).length;
      const toolNames = HELMIAN_ACTION_TOOL_NAMES;
      return {
        format: 'helmion.cloud-admin-control-surface.v3',
        tenant: tenant.rows[0],
        actor: { subject: actor.subject, role: actor.role },
        sections: [
          { id: 'tools', state: 'configurable', action: 'preview_then_confirm_platform_global_kill_switches' },
          { id: 'release', state: deployment.ready ? 'ready' : 'blocked', action: 'view_release_preflight' },
          { id: 'migrations', state: migrationStates.every((state) => state === 'applied') && unexpectedCount === 0 ? 'ready' : 'blocked', action: 'view_migration_readiness' },
          { id: 'audit', state: 'read_only', action: 'view_tenant_audit_posture' },
        ],
        database: { connected: true, targetVerified: true, environment: deployment.environment, provider: deployment.provider },
        tools: {
          count: toolNames.length,
          names: toolNames,
          genericTools: false,
          humeAttached: { count: 0, names: [] },
          helmianHands: {
            available: toolNames,
            enabled: actionPolicy.enabledActions,
            policyManaged: HELMIAN_ACTION_TOOL_NAMES,
            driverSafety: {
              available: AIMFORGE_EQUIPMENT_SAFETY_TOOL_NAMES,
              scope: 'signed_driver_mobile_session_with_server_focused_assignment',
              authority: 'aimforge_live_safety_service',
              holdRelease: false,
            },
            policyVersion: actionPolicy.version,
            policySource: actionPolicy.source,
            policyScope: actionPolicy.scope,
            effect: actionPolicy.effect,
          },
          invocation: 'not_performed',
        },
        release: { ready: deployment.ready, missingEnvironmentNames: deployment.missing },
        migrations: {
          expectedCount: expectedMigrations.length,
          appliedCount: migrationStates.filter((state) => state === 'applied').length,
          pendingCount: migrationStates.filter((state) => state === 'pending').length,
          mismatchCount: migrationStates.filter((state) => state === 'mismatch').length,
          unexpectedCount,
          ready: migrationStates.every((state) => state === 'applied') && unexpectedCount === 0,
        },
        audit: { eventCount: audit.rows[0]?.count ?? 0, pendingOutboxCount: outbox.rows[0]?.count ?? 0 },
        authorization: 'oidc_identity_plus_neon_membership_verified',
        invocation: 'read_only',
        mutation: 'not_performed',
      };
    });
  }

  async function recentAuditEvents(actor) {
    const context = actorContext(actor);
    return withTenantTransaction(pool, context, async (client) => {
      await requireActiveTenantMembership(client, context);
      const result = await client.query(
        `select id, action_type, decision, privacy_summary, created_at
         from helmion.audit_events
         where tenant_id=$1
         order by created_at desc, id desc
         limit 25`,
        [context.tenantId],
      );
      // rows.map avoids spread (breaks arrays).
      return { events: result.rows.map((row) => ({
        id: String(row.id),
        actionType: String(row.action_type).slice(0, 120),
        decision: String(row.decision).slice(0, 40),
        summary: String(row.privacy_summary).slice(0, 240),
        createdAt: row.created_at,
      })) };
    }).then((result) => result.events);
  }

  async function workspaceSnapshot(actor) {
    const events = await recentAuditEvents(actor);
    const agentEvents = events.map((event) => {
      const match = /^agent:([a-z0-9-]+):(idle|running|blocked|waiting)$/u.exec(event.actionType.toLowerCase());
      return match ? { agentId: match[1], status: match[2], lastAction: event.summary, occurredAt: event.createdAt } : null;
    }).filter(Boolean);
    return buildMaestroWorkspaceSnapshot({ tenantId: actor.tenantId, events: agentEvents });
  }

  async function handler(request, response, requestUrl = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)) {
    const inboundProvider = requestUrl.pathname === LIVE_CONNECTOR_SLACK_INBOUND_PATH ? 'slack' : requestUrl.pathname === LIVE_CONNECTOR_DISCORD_INBOUND_PATH ? 'discord' : null;
    if (inboundProvider) {
      if (request.method !== 'POST') { send(response, 405, JSON.stringify({ valid: false, code: 'CONNECTOR_METHOD_NOT_ALLOWED' }), 'application/json; charset=utf-8', { allow: 'POST' }); return true; }
      try {
        if (typeof connectorRegistrations.resolveEnabled !== 'function' || typeof resolveConnectorSecret !== 'function' || typeof connectorResolveUser !== 'function' || typeof connectorResolveChannel !== 'function') throw Object.assign(new Error('connector inbound runtime is not configured'), { status: 503 });
        const resolved = await connectorRegistrations.resolveEnabled(inboundProvider);
        if (resolved.registration.lifecycle !== 'enabled' || resolved.registration.enabled !== true || resolved.registration.publicEndpointReady !== true) throw Object.assign(new Error('connector registration is not ready'), { status: 503 });
        const reference = resolved.registration.secretReferenceName;
        if (!reference) throw Object.assign(new Error('connector signing reference is unavailable'), { status: 503 });
        const credential = await resolveConnectorSecret({ provider: inboundProvider, secretReferenceName: reference });
        if (!credential) throw Object.assign(new Error('connector signing credential is unavailable'), { status: 503 });
        const rawBody = await readRawBody(request);
        const timestamp = inboundProvider === 'slack' ? request.headers['x-slack-request-timestamp'] : request.headers['x-signature-timestamp'];
        const signature = inboundProvider === 'slack' ? request.headers['x-slack-signature'] : request.headers['x-signature-ed25519'];
        if (inboundProvider === 'slack') verifySlackRequest({ rawBody, timestamp, signature, signingSecret: credential });
        else verifyDiscordInteraction({ rawBody, timestamp, signature, publicKey: credential });
        let payload; try { payload = JSON.parse(rawBody); } catch { throw Object.assign(new Error('connector payload is not valid JSON'), { status: 400 }); }
        const channelId = String(payload?.channelId ?? payload?.channel_id ?? '').trim();
        if (!channelId || !resolved.registration.allowedInboundChannels.some((channel) => channel.enabled && channel.externalChannelId === channelId)) throw Object.assign(new Error('connector channel is not registered for inbound delivery'), { status: 403 });
        const sessionId = `connector-${inboundProvider}-${String(payload?.eventId ?? payload?.event_id ?? payload?.id ?? '').slice(0, 160)}`;
        const result = await receiveInboundConnectorEvent({ provider: inboundProvider, rawBody, payload, headers: { timestamp, signature }, signingSecret: inboundProvider === 'slack' ? credential : undefined, publicKey: inboundProvider === 'discord' ? credential : undefined, resolveUser: connectorResolveUser, resolveChannel: connectorResolveChannel, persistReceipt: async (binding) => { if (binding.tenantId !== resolved.tenantId) throw new Error('connector registration Organization mismatch'); return envoy.appendConnectorMessage({ ...binding, sessionId, requestId: sessionId }); } });
        send(response, 200, JSON.stringify({ valid: true, ...result }));
      } catch (error) { const status = error?.status === 503 ? 503 : error?.status === 413 ? 413 : error?.status === 403 ? 403 : error?.status === 409 ? 409 : 400; send(response, status, JSON.stringify({ valid: false, code: status === 503 ? 'CONNECTOR_RUNTIME_UNAVAILABLE' : status === 403 ? 'CONNECTOR_NOT_REGISTERED' : status === 409 ? 'CONNECTOR_REGISTRATION_AMBIGUOUS' : 'CONNECTOR_INBOUND_INVALID' })); }
      return true;
    }
    if (requestUrl.pathname.startsWith('/api/admin/') && !originAllowed(request, env)) {
      send(response, 403, JSON.stringify({ valid: false, code: 'ADMIN_ORIGIN_REQUIRED' }));
      return true;
    }
    // The /admin console pages are HIDDEN (Troy's order, 2026-11-04): the
    // console is the first mock-up, retired from view — not deleted. Its
    // page and asset routes 302 to the workbench (/app/) so nobody can go
    // to it; the page files and this handler's plumbing stay in place. The
    // plumbing under the same prefix is NOT hidden: /admin/auth/* (the
    // workbench's own sign-in/sign-out) and /api/admin/* (its session and
    // Envoy APIs) keep behaving exactly as before.
    if (request.method === 'GET' && (requestUrl.pathname === LIVE_ADMIN_PAGE_PATH || requestUrl.pathname === `${LIVE_ADMIN_PAGE_PATH}/` || requestUrl.pathname === LIVE_ADMIN_SCRIPT_PATH || requestUrl.pathname === LIVE_ADMIN_ENVOY_CLIENT_PATH || requestUrl.pathname === LIVE_ADMIN_CORA_CONFIG_CLIENT_PATH)) { send(response, 302, '', 'text/plain; charset=utf-8', { location: `${LIVE_APP_PAGE_PATH}/` }); return true; }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_LOGIN_PATH) {
      try {
        const login = await identity.beginLogin();
        const cookies = [`helmion_admin_login_state=${login.state}; ${cookieOptions('/admin')}`];
        // Fixed destination (no open redirect).
        if (requestUrl.searchParams.get('return') === LIVE_APP_PAGE_PATH) cookies.push(`helmion_admin_return=app; Max-Age=3600; ${cookieOptions('/admin')}`);
        send(response, 302, '', 'text/plain; charset=utf-8', { location: login.url, 'set-cookie': cookies.length === 1 ? cookies[0] : cookies });
      }
      catch { send(response, 503, JSON.stringify({ error: 'identity_gateway_unavailable', code: 'ADMIN_IDENTITY_NOT_CONFIGURED' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_JOIN_PATH) {
      const token = requestUrl.searchParams.get('token') ?? '';
      if (!INVITE_TOKEN.test(token)) { send(response, 302, '', 'text/plain; charset=utf-8', { location: '/join?error=invalid' }); return true; }
      const next = requestUrl.searchParams.get('mode') === 'signin' ? LIVE_ADMIN_LOGIN_PATH : LIVE_ADMIN_SIGNUP_PATH;
      send(response, 302, '', 'text/plain; charset=utf-8', { location: next, 'set-cookie': [`helmion_admin_join=${token}; Max-Age=3600; ${cookieOptions('/admin')}`, `helmion_admin_return=app; Max-Age=3600; ${cookieOptions('/admin')}`] });
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_SIGNUP_PATH) {
      try {
        // Clerk registration lives on the Account Portal host; the issuer
        // (Frontend API) host 404s /sign-up.
        const signup = new URL('/sign-up', identity.accountPortal ?? identity.issuer);
        signup.searchParams.set('redirect_url', new URL(LIVE_ADMIN_LOGIN_PATH, requestOrigin(request, env)).toString());
        // Fixed post-signup target.
        const extra = requestUrl.searchParams.get('return') === LIVE_APP_PAGE_PATH ? { 'set-cookie': `helmion_admin_return=app; Max-Age=3600; ${cookieOptions('/admin')}` } : {};
        send(response, 302, '', 'text/plain; charset=utf-8', { location: signup.toString(), ...extra });
      } catch { send(response, 503, JSON.stringify({ error: 'identity_gateway_unavailable', code: 'ADMIN_IDENTITY_NOT_CONFIGURED' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CALLBACK_PATH) {
      try {
        const code = requestUrl.searchParams.get('code') ?? '';
        const state = requestUrl.searchParams.get('state') ?? '';
        const providerError = requestUrl.searchParams.get('error');
        if (providerError) throw Object.assign(new Error('OIDC provider returned an error'), { stage: 'provider_error', oauthError: providerError.slice(0, 64) });
        if (!code) throw Object.assign(new Error('OIDC callback missing code'), { stage: 'missing_code' });
        const cookieState = cookieValue(request, 'helmion_admin_login_state');
        if (!cookieState) throw Object.assign(new Error('OIDC login cookie missing'), { stage: 'state_cookie_missing' });
        if (state !== cookieState) throw Object.assign(new Error('OIDC callback state mismatch'), { stage: 'state_mismatch' });
        const returnToApp = cookieValue(request, 'helmion_admin_return') === 'app';
        const joinToken = cookieValue(request, 'helmion_admin_join');
        // /app+invite: 30d; owner console: 8h.
        const remember = returnToApp || Boolean(joinToken);
        const result = await identity.finishLogin(code, state, { remember });
        const sessionCookie = (path) => `helmion_admin_session=${result.sessionId}; ${remember ? `Max-Age=${APP_SESSION_MAX_AGE_SECONDS}; ` : ''}${cookieOptions(path)}`;
        let location = returnToApp ? `${LIVE_APP_PAGE_PATH}/` : `${LIVE_ADMIN_PAGE_PATH}/`;
        if (joinToken) {
          try { const joined = await invites.redeem(identity.getSession(result.sessionId)?.subject, joinToken); location = `${LIVE_APP_PAGE_PATH}/?joined=${joined.joined ? '1' : '0'}`; }
          catch (error) { location = `/join?error=${encodeURIComponent(String(error?.code ?? 'join_failed').toLowerCase())}`; }
        }
        send(response, 302, '', 'text/plain; charset=utf-8', { location, 'set-cookie': [
          `helmion_admin_join=; Max-Age=0; ${cookieOptions('/admin')}`,
          `helmion_admin_return=; Max-Age=0; ${cookieOptions('/admin')}`,
          sessionCookie('/admin'),
          sessionCookie('/api/admin'),
          `helmion_admin_login_state=; Max-Age=0; ${cookieOptions('/admin')}`,
        ] });
      } catch (error) {
        // OAuth stage/code only; never secrets.
        const detail = { stage: error?.stage ?? 'unknown', ...(error?.oauthError ? { oauthError: error.oauthError } : {}), ...(error?.httpStatus ? { httpStatus: error.httpStatus } : {}) };
        noteAttempt('admin.oidc_callback', 'denied', { ...detail, message: String(error?.message ?? '').slice(0, 120) });
        send(response, 401, JSON.stringify({ error: 'identity_callback_rejected', code: 'ADMIN_IDENTITY_REJECTED', ...detail, retry: '/admin/auth/login' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_SESSION_PATH) {
      try {
        try { await claimFirstOwner({ pool, env, session: sessionIdentity(request), logger: noteAttempt }); } catch { /* claim is best-effort; membership check below decides */ }
        const actor = requestUrl.searchParams.get('scope') === 'member' ? await activeTenantActor(request) : await activeActor(request);
        // The workspace's own name rides the session read: helmion.tenants
        // holds it (the control surface reads the same row), and without it
        // the client can only show the tenant UUID's placeholder. Best-
        // effort — a failed lookup must never fail the session read itself.
        let tenantName = null;
        try {
          const client = await pool.connect();
          try {
            const tenant = await client.query('select display_name from helmion.tenants where tenant_id=$1', [actor.tenantId]);
            tenantName = String(tenant.rows[0]?.display_name ?? '').trim() || null;
          } finally { client.release(); }
        } catch { /* the name is decoration on the session read */ }
        send(response, 200, JSON.stringify({ authenticated: true, actor: { subject: actor.subject, tenantId: actor.tenantId, role: actor.role, ...(tenantName ? { tenantName } : {}) } }));
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        const signedIn = sessionIdentity(request);
        send(response, denied ? 403 : 503, JSON.stringify({ authenticated: false, signedIn: Boolean(signedIn?.subject), ...(signedIn?.subject ? { subject: signedIn.subject } : {}), code: denied ? 'ADMIN_MEMBERSHIP_REQUIRED' : 'ADMIN_DATABASE_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_MEMBERSHIPS_PATH) {
      try {
        try { await claimFirstOwner({ pool, env, session: sessionIdentity(request), logger: noteAttempt }); } catch { /* claim is best-effort; membership check below decides */ }
        const actor = await deriveTenantActor(request);
        const client = await pool.connect();
        try {
          const result = await client.query(
            `select m.tenant_id, m.role, t.display_name
             from helmion.tenant_memberships m
             left join helmion.tenants t on t.tenant_id = m.tenant_id
             where m.subject=$1 and m.active=true
             order by m.created_at asc, m.tenant_id asc`,
            [actor.subject],
          );
          send(response, 200, JSON.stringify({ memberships: result.rows.map((row) => ({ tenantId: row.tenant_id, name: String(row.display_name ?? '').trim() || null, role: row.role, selected: row.tenant_id === actor.tenantId })) }));
        } finally { client.release(); }
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        send(response, denied ? 403 : 503, JSON.stringify({ valid: false, code: denied ? 'ADMIN_MEMBERSHIP_REQUIRED' : 'ADMIN_DATABASE_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_SELECT_PATH) {
      try {
        // The selection belongs to the signed-in person, so it is
        // recorded from the member session itself — never from a
        // device token or a bearer — and only after the person's own
        // active membership in the named workspace is proven. A
        // non-member selection is refused and sets no cookie.
        const session = sessionIdentity(request);
        if (!session?.subject) throw Object.assign(new Error('Workspace selection requires a signed-in member session'), { status: 403, code: 'WORKSPACE_SELECTION_SESSION_REQUIRED' });
        const body = await readJsonObject(request);
        exactKeys(body, ['tenantId']);
        const tenantId = typeof body.tenantId === 'string' ? body.tenantId.trim() : '';
        if (!tenantId || tenantId.length > 128) throw Object.assign(new Error('Workspace selection tenantId is invalid'), { status: 400, code: 'WORKSPACE_SELECTION_INPUT_INVALID' });
        const client = await pool.connect();
        let membership;
        try {
          membership = await client.query(
            `select m.tenant_id, m.role, t.display_name
             from helmion.tenant_memberships m
             left join helmion.tenants t on t.tenant_id = m.tenant_id
             where m.subject=$1 and m.tenant_id=$2 and m.active=true`,
            [session.subject, tenantId],
          );
        } finally { client.release(); }
        if (membership.rowCount !== 1) throw Object.assign(new Error('Workspace selection requires an active membership in that workspace'), { status: 403, code: 'WORKSPACE_SELECTION_MEMBERSHIP_REQUIRED' });
        const row = membership.rows[0];
        const selection = signTenantSelection(row.tenant_id, tenantSelectionSecret(env));
        send(response, 200, JSON.stringify({ valid: true, selected: { tenantId: row.tenant_id, name: String(row.display_name ?? '').trim() || null, role: row.role } }), 'application/json; charset=utf-8', { 'set-cookie': `${TENANT_SELECTION_COOKIE}=${selection}; Max-Age=${APP_SESSION_MAX_AGE_SECONDS}; ${cookieOptions('/api/admin')}` });
      } catch (error) {
        const status = error?.status === 403 ? 403 : error?.status === 400 ? 400 : error?.status === 413 ? 413 : error?.status === 415 ? 415 : 503;
        send(response, status, JSON.stringify({ valid: false, code: error?.code ?? (status === 403 ? 'WORKSPACE_SELECTION_FORBIDDEN' : status === 503 ? 'WORKSPACE_SELECTION_UNAVAILABLE' : 'WORKSPACE_SELECTION_INPUT_INVALID') }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_GEMINI_OAUTH_START_PATH) {
      try {
        const actor = await activeTenantActor(request);
        if (!['owner', 'admin'].includes(String(actor.role).toLowerCase())) throw Object.assign(new Error('Provider OAuth requires owner or admin membership'), { status: 403, code: 'PROVIDER_OAUTH_MEMBERSHIP_REQUIRED' });
        const config = resolveGeminiOAuthConfig(env, requestOrigin(request, env));
        if (!config.configured) throw Object.assign(new Error('Gemini OAuth client registration is not configured'), { status: 503, code: config.code });
        const readiness = await readGeminiOAuthReadiness({ pool, config, vaultAdapter: providerVaultAdapter });
        if (!readiness.ready) throw Object.assign(new Error('Gemini OAuth deployment is not ready'), { status: 503, code: readiness.code });
        const pkce = createGeminiOAuthPkce();
        const authorization = createCloudOAuthAuthorization({ tenant_id: actor.tenantId, actor_role: actor.role, provider_id: 'gemini', client_id: config.clientId, state: pkce.state, code_challenge: pkce.codeChallenge, code_challenge_method: pkce.codeChallengeMethod, redirect_uri: config.redirectUri, scopes: config.scopes });
        if (!authorization.valid) throw Object.assign(new Error('Gemini OAuth authorization contract rejected configuration'), { status: 503, code: 'GEMINI_OAUTH_CONFIGURATION_INVALID' });
        const transaction = await providerConnections.createOAuthTransaction(actor, { providerId: 'gemini', state: pkce.state, clientId: config.clientId, redirectUri: config.redirectUri, codeChallenge: pkce.codeChallenge, credentialReference: geminiCredentialReference(actor.tenantId) });
        send(response, 302, '', 'text/plain; charset=utf-8', { location: authorization.result.authorization_url, 'set-cookie': [oauthCookie('helmion_gemini_oauth_state', pkce.state), oauthCookie('helmion_gemini_oauth_verifier', pkce.codeVerifier)] });
        noteAttempt('provider.oauth.start', 'allowed', { providerId: 'gemini', transactionId: transaction.transaction.id });
      } catch (error) {
        const status = error?.status === 403 ? 403 : error?.status === 503 ? 503 : error?.status === 400 || error instanceof TypeError ? 400 : 503;
        send(response, status, JSON.stringify({ valid: false, code: error?.code ?? (status === 403 ? 'PROVIDER_OAUTH_MEMBERSHIP_REQUIRED' : status === 503 ? 'GEMINI_OAUTH_UNAVAILABLE' : 'GEMINI_OAUTH_INPUT_INVALID') }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_GEMINI_OAUTH_CALLBACK_PATH) {
      const clearCookies = [oauthCookie('helmion_gemini_oauth_state', '', 0), oauthCookie('helmion_gemini_oauth_verifier', '', 0)];
      let callbackActor = null;
      let claimedTransaction = null;
      try {
        const actor = await activeTenantActor(request);
        callbackActor = actor;
        if (!['owner', 'admin'].includes(String(actor.role).toLowerCase())) throw Object.assign(new Error('Provider OAuth requires owner or admin membership'), { status: 403, code: 'PROVIDER_OAUTH_MEMBERSHIP_REQUIRED' });
        const state = requestUrl.searchParams.get('state') ?? '';
        const code = requestUrl.searchParams.get('code') ?? '';
        if (!state || !code || state !== cookieValue(request, 'helmion_gemini_oauth_state')) throw Object.assign(new Error('Gemini OAuth callback state is invalid'), { status: 400, code: 'GEMINI_OAUTH_CALLBACK_STATE_INVALID' });
        const claimed = await providerConnections.claimOAuthTransaction(actor, { providerId: 'gemini', state });
        if (!claimed.durable) throw Object.assign(new Error('Gemini OAuth transaction is not pending'), { status: 400, code: claimed.code });
        claimedTransaction = claimed.transaction;
        const verifier = cookieValue(request, 'helmion_gemini_oauth_verifier');
        if (!verifier) throw Object.assign(new Error('Gemini OAuth verifier is missing'), { status: 400, code: 'GEMINI_OAUTH_VERIFIER_MISSING' });
        const result = await providerConnections.exchangeOAuth(actor, { providerId: claimed.transaction.providerId, clientId: claimed.transaction.clientId, code, codeVerifier: verifier, codeChallenge: claimed.transaction.codeChallenge, redirectUri: claimed.transaction.redirectUri, credentialReference: claimed.transaction.credentialReference });
        await providerConnections.finishOAuthTransaction(actor, { transactionId: claimed.transaction.id, status: result.durable ? 'completed' : 'failed', errorCode: result.durable ? null : result.exchange?.status ?? 'OAUTH_EXCHANGE_FAILED' });
        const outcome = result.durable ? 'connected' : 'error';
        send(response, 302, '', 'text/plain; charset=utf-8', { location: `${LIVE_ADMIN_PAGE_PATH}/?provider_oauth=${outcome}`, 'set-cookie': clearCookies });
        noteAttempt('provider.oauth.callback', result.durable ? 'allowed' : 'blocked', { providerId: 'gemini', transactionId: claimed.transaction.id, outcome });
      } catch (error) {
        if (callbackActor && claimedTransaction?.id) {
          try { await providerConnections.finishOAuthTransaction(callbackActor, { transactionId: claimedTransaction.id, status: 'failed', errorCode: error?.code ?? 'GEMINI_OAUTH_CALLBACK_FAILED' }); } catch { /* preserve the original bounded callback error */ }
        }
        const status = error?.status === 403 ? 403 : error?.status === 400 || error instanceof TypeError ? 400 : 503;
        send(response, status, JSON.stringify({ valid: false, code: error?.code ?? (status === 403 ? 'PROVIDER_OAUTH_MEMBERSHIP_REQUIRED' : status === 400 ? 'GEMINI_OAUTH_CALLBACK_INVALID' : 'GEMINI_OAUTH_UNAVAILABLE') }), 'application/json; charset=utf-8', { 'set-cookie': clearCookies });
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_LOGOUT_PATH) {
      identity.revokeSession?.(cookieValue(request, 'helmion_admin_session'));
      const after = requestUrl.searchParams.get('return') === LIVE_APP_PAGE_PATH ? `${LIVE_APP_PAGE_PATH}/` : `${LIVE_ADMIN_PAGE_PATH}/`;
      // Clearing the Helmian cookie is only half a sign-out: the Clerk
      // browser session on the account host survives it, and the next login
      // silently re-authenticates the same Clerk user. Logout therefore
      // continues through the sign-out handoff page, which ends the Clerk
      // session with ClerkJS signOut() (the call the Herald shell already
      // uses) and then lands on `after`. The handoff honors only the two
      // destinations minted here, so it cannot become an open redirect.
      const location = `${LIVE_SIGN_OUT_HANDOFF_PATH}?return=${encodeURIComponent(after)}`;
      send(response, 302, '', 'text/plain; charset=utf-8', { location, 'set-cookie': [
        `helmion_admin_session=; Max-Age=0; ${cookieOptions('/admin')}`,
        `helmion_admin_session=; Max-Age=0; ${cookieOptions('/api/admin')}`,
      ] });
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CONTROL_PATH) {
      try {
        const actor = await activeActor(request);
        send(response, 200, JSON.stringify({ valid: true, result: await controlSurface(actor) }));
      }
      catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        send(response, denied ? 403 : 503, JSON.stringify({ valid: false, code: denied ? 'ADMIN_MEMBERSHIP_REQUIRED' : 'ADMIN_DATABASE_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_DESKTOP_PARITY_PATH) {
      try {
        const actor = await activeTenantActor(request);
        send(response, 200, JSON.stringify({ valid: true, tenantId: actor.tenantId, ...buildDesktopParityManifest() }));
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        send(response, denied ? 403 : 503, JSON.stringify({ valid: false, code: denied ? 'DESKTOP_PARITY_MEMBERSHIP_REQUIRED' : 'DESKTOP_PARITY_UNAVAILABLE' }));
      }
      return true;
    }
    if (requestUrl.pathname === LIVE_ADMIN_PROVIDER_CONNECTIONS_PATH && (request.method === 'GET' || request.method === 'POST')) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) {
          throw Object.assign(new Error('authority selector is not accepted'), { status: 400, code: 'PROVIDER_CONNECTION_SELECTOR_INVALID' });
        }
        const actor = await activeTenantActor(request);
        if (request.method === 'GET') {
          send(response, 200, JSON.stringify({ valid: true, ...await providerConnections.list(actor) }));
        } else {
          const body = await readJsonObject(request);
          const allowed = new Set(['authMode', 'codeChallenge', 'codeChallengeMethod', 'credentialReference', 'providerId', 'state']);
          if (Object.keys(body).some((key) => !allowed.has(key))) throw Object.assign(new Error('Request body has unexpected fields'), { status: 400, code: 'PROVIDER_CONNECTION_INPUT_INVALID' });
          send(response, 200, JSON.stringify({ valid: true, ...await providerConnections.save(actor, body) }));
        }
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        const status = denied ? 403 : error?.status === 400 || error instanceof TypeError ? 400 : 503;
        const code = denied ? 'PROVIDER_CONNECTION_MEMBERSHIP_REQUIRED' : error?.code ?? (status === 400 ? 'PROVIDER_CONNECTION_INPUT_INVALID' : 'PROVIDER_CONNECTION_UNAVAILABLE');
        send(response, status, JSON.stringify({ valid: false, code }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_EVENTS_EXPORT_PATH) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'provider', 'model', 'include_payload'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('export selector is not accepted'), { status: 400 });
        const format = requestUrl.searchParams.get('format');
        if (format && format !== 'csv') throw Object.assign(new Error('export format is invalid'), { status: 400 });
        const exportQuery = normalizeAuditExportQuery({
          action: requestUrl.searchParams.get('action'), actor: requestUrl.searchParams.get('actor'), status: requestUrl.searchParams.get('status'), from: requestUrl.searchParams.get('from'), to: requestUrl.searchParams.get('to'), limit: requestUrl.searchParams.get('limit'),
        });
        const actor = await activeTenantActor(request);
        const result = await auditEvents.exportCsv(actor, {
          ...exportQuery,
        });
        send(response, 200, result.csv, 'text/csv; charset=utf-8', {
          'content-disposition': 'attachment; filename="helmian-audit-export.csv"',
          'x-helmian-audit-export-empty': String(result.empty),
          'x-helmian-audit-export-truncated': String(result.hasMore),
          'x-helmian-audit-export-receipt': result.receiptId ?? '',
        });
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        send(response, denied ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: denied ? (error?.code === 'AUDIT_ATTRIBUTE_POLICY_DENIED' ? 'AUDIT_ATTRIBUTE_POLICY_DENIED' : 'AUDIT_MEMBERSHIP_REQUIRED') : error?.code ?? (error?.status === 400 ? 'AUDIT_EXPORT_INVALID' : 'AUDIT_EXPORT_UNAVAILABLE') }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_EVENTS_PATH) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 });
        const actor = await activeTenantActor(request);
        send(response, 200, JSON.stringify({ valid: true, ...await auditEvents.list(actor, {
          action: requestUrl.searchParams.get('action'), actor: requestUrl.searchParams.get('actor'), status: requestUrl.searchParams.get('status'), from: requestUrl.searchParams.get('from'), to: requestUrl.searchParams.get('to'), cursor: requestUrl.searchParams.get('cursor'), limit: requestUrl.searchParams.get('limit'),
        }) }));
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        send(response, denied ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: denied ? (error?.code === 'AUDIT_ATTRIBUTE_POLICY_DENIED' ? 'AUDIT_ATTRIBUTE_POLICY_DENIED' : 'AUDIT_MEMBERSHIP_REQUIRED') : error?.status === 400 ? 'AUDIT_QUERY_INVALID' : 'AUDIT_DATABASE_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_PATH) {
      try {
        const actor = await activeActor(request);
        send(response, 200, JSON.stringify({ valid: true, workspace: await workspaceSnapshot(actor) }));
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        send(response, denied ? 403 : 503, JSON.stringify({ valid: false, code: denied ? 'ADMIN_MEMBERSHIP_REQUIRED' : 'ADMIN_DATABASE_READ_FAILED' }));
      }
      return true;
    }
    if ([LIVE_JOIN_PREVIEW_PATH, LIVE_INVITES_PATH, LIVE_INVITES_REVOKE_PATH, LIVE_DESKTOP_LINK_START_PATH, LIVE_DESKTOP_LINK_EXCHANGE_PATH, LIVE_DESKTOP_LINK_REVOKE_PATH].includes(requestUrl.pathname)) {
      const path = requestUrl.pathname; const method = request.method;
      try {
        if (method === 'GET' && path === LIVE_JOIN_PREVIEW_PATH) { send(response, 200, JSON.stringify({ valid: true, ...await invites.preview(requestUrl.searchParams.get('token')) })); return true; }
        if (method === 'GET' && path === LIVE_INVITES_PATH) { const actor = await activeActor(request); send(response, 200, JSON.stringify({ valid: true, ...await invites.list(actor) })); return true; }
        if (method === 'POST' && path === LIVE_INVITES_PATH) { const actor = await activeActor(request); const body = await readJsonObject(request); for (const k of Object.keys(body)) if (!['expiresInDays', 'maxUses'].includes(k)) throw Object.assign(new Error('unexpected field'), { status: 400 }); send(response, 200, JSON.stringify({ valid: true, ...await invites.create(actor, body, requestOrigin(request, env)) })); return true; }
        if (method === 'POST' && path === LIVE_INVITES_REVOKE_PATH) { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['id']); send(response, 200, JSON.stringify({ valid: true, ...await invites.revoke(actor, body.id) })); return true; }
        if (method === 'POST' && path === LIVE_DESKTOP_LINK_START_PATH) { const actor = await activeTenantActor(request); const body = await readJsonObject(request).catch(() => ({})); send(response, 200, JSON.stringify({ valid: true, ...await invites.startDesktopLink(actor, body?.label ?? null) })); return true; }
        if (method === 'POST' && path === LIVE_DESKTOP_LINK_EXCHANGE_PATH) { const body = await readJsonObject(request); exactKeys(body, ['code']); send(response, 200, JSON.stringify({ valid: true, ...await invites.exchangeDesktopCode(body.code) })); return true; }
        if (method === 'POST' && path === LIVE_DESKTOP_LINK_REVOKE_PATH) { send(response, 200, JSON.stringify({ valid: true, ...await invites.revokeDesktopToken(bearerToken(request)) })); return true; }
        send(response, 405, JSON.stringify({ valid: false, code: 'METHOD_NOT_ALLOWED' })); return true;
      } catch (error) {
        const status = error instanceof TenantAuthorizationError ? 403 : [400, 403, 409, 410].includes(error?.status) ? error.status : 503;
        send(response, status, JSON.stringify({ valid: false, code: error?.code ?? (status === 403 ? 'FORBIDDEN' : status === 503 ? 'UNAVAILABLE' : 'INVALID') }));
        return true;
      }
    }
    if (requestUrl.pathname === LIVE_APP_SESSIONS_PATH || requestUrl.pathname === LIVE_APP_SESSIONS_ARCHIVE_PATH || requestUrl.pathname === LIVE_APP_SESSION_STEPS_PATH || requestUrl.pathname === LIVE_APP_SESSION_STEPS_UPDATE_PATH) {
      const fail = (error) => {
        const status = error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 || error?.status === 404 ? error.status : 503;
        send(response, status, JSON.stringify({ valid: false, code: status === 403 ? 'APP_SESSIONS_FORBIDDEN' : status === 404 ? 'APP_SESSION_NOT_FOUND' : status === 400 ? 'APP_SESSION_INVALID' : 'APP_SESSIONS_UNAVAILABLE' }));
      };
      try {
        if (request.method === 'GET' && requestUrl.pathname === LIVE_APP_SESSIONS_PATH) { const actor = await activeActor(request); send(response, 200, JSON.stringify({ valid: true, ...await appSessions.list(actor) })); return true; }
        if (request.method === 'POST' && requestUrl.pathname === LIVE_APP_SESSIONS_PATH) { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['idempotencyKey', 'name', 'provider']); send(response, 200, JSON.stringify({ valid: true, ...await appSessions.create(actor, body) })); return true; }
        if (request.method === 'GET' && requestUrl.pathname === LIVE_APP_SESSION_STEPS_PATH) { const actor = await activeActor(request); send(response, 200, JSON.stringify({ valid: true, ...await appSessions.steps(actor, requestUrl.searchParams.get('sessionId')) })); return true; }
        if (request.method === 'POST' && requestUrl.pathname === LIVE_APP_SESSION_STEPS_PATH) { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['sessionId', 'steps']); send(response, 200, JSON.stringify({ valid: true, ...await appSessions.setPlan(actor, body) })); return true; }
        if (request.method === 'POST' && requestUrl.pathname === LIVE_APP_SESSION_STEPS_UPDATE_PATH) { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['position', 'sessionId', 'status']); send(response, 200, JSON.stringify({ valid: true, ...await appSessions.updateStep(actor, body) })); return true; }
        if (request.method === 'POST' && requestUrl.pathname === LIVE_APP_SESSIONS_ARCHIVE_PATH) { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['id']); send(response, 200, JSON.stringify({ valid: true, ...await appSessions.archive(actor, body.id) })); return true; }
        send(response, 405, JSON.stringify({ valid: false, code: 'METHOD_NOT_ALLOWED' })); return true;
      } catch (error) { fail(error); return true; }
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_ENVOY_CHANNELS_PATH) {
      try { const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await envoy.listChannels(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ENVOY_MEMBERSHIP_REQUIRED' : 'ENVOY_DATABASE_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_ENVOY_CHANNELS_PATH) {
      try { const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['kind', 'slug', 'title']); send(response, 200, JSON.stringify({ valid: true, ...await envoy.createChannel(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ENVOY_MEMBERSHIP_REQUIRED' : 'ENVOY_CHANNEL_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_ENVOY_MESSAGES_PATH) {
      try { const actor = await activeTenantActor(request); const channelId = requestUrl.searchParams.get('channel_id'); if (requestUrl.searchParams.has('tenant_id')) throw new Error('tenant selector is not accepted'); send(response, 200, JSON.stringify({ valid: true, ...await envoy.listMessages(actor, channelId, requestUrl.searchParams.get('limit'), requestUrl.searchParams.get('after_id')) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ENVOY_MEMBERSHIP_REQUIRED' : 'ENVOY_MESSAGE_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_ENVOY_STREAM_PATH) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 });
        const actor = await activeTenantActor(request);
        const channelId = requestUrl.searchParams.get('channel_id');
        const afterId = requestUrl.searchParams.get('after_id') ?? request.headers['last-event-id'] ?? null;
        await streamEnvoyMessages(request, response, actor, channelId, afterId);
      } catch (error) {
        send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ENVOY_MEMBERSHIP_REQUIRED' : 'ENVOY_STREAM_INVALID' }));
      }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_ENVOY_MESSAGES_PATH) {
      try { const actor = await activeTenantActor(request); const body = await readJsonObject(request, ENVOY_MESSAGE_MAX_BODY_BYTES); if (Object.keys(body).some((key) => !['attachments', 'body', 'channelId', 'idempotencyKey', 'metadata'].includes(key))) throw Object.assign(new Error('Request body has unexpected fields'), { status: 400, code: 'ACTION_POLICY_INPUT_INVALID' }); if (Object.prototype.hasOwnProperty.call(body, 'tenantId')) throw new Error('tenant selector is not accepted'); send(response, 200, JSON.stringify({ valid: true, ...await envoy.appendMessage(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ENVOY_MEMBERSHIP_REQUIRED' : 'ENVOY_MESSAGE_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_GUARD_BROWSER_EVENTS_PATH) {
      try {
        const desktop = await invites.desktopIdentity(bearerToken(request)).catch(() => null);
        if (!desktop?.subject || !desktop?.tenantId) throw Object.assign(new Error('Device token required'), { status: 403 });
        const body = await readJsonObject(request);
        // 1 finding or { findings: [...] }.
        const inputs = Array.isArray(body.findings)
          ? body.findings
          : (exactKeys(body, ['fingerprint', 'source', 'severity', 'title', 'detail', 'pageRef']), [body]);
        if (Object.prototype.hasOwnProperty.call(body, 'tenantId')) throw new Error('tenant selector is not accepted');
        if (inputs.length > 50) throw Object.assign(new Error('batch too large'), { status: 400 });
        const results = [];
        for (const input of inputs) {
          results.push(await guard.ingestFinding({ tenantId: desktop.tenantId, subject: desktop.subject }, input));
        }
        send(response, 200, JSON.stringify({ valid: true, ingested: results.length, results }));
      }
      catch (error) { send(response, error?.status === 403 ? 403 : error?.code === '42P01' ? 503 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'GUARD_DEVICE_REQUIRED' : error?.code === '42P01' ? 'GUARD_MIGRATION_PENDING' : 'GUARD_FINDING_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ARTIFACT_EXECUTION_RESULT_PATH) {
      try {
        const desktop = await invites.desktopIdentity(bearerToken(request)).catch(() => null);
        if (!desktop?.subject || !desktop?.tenantId) throw Object.assign(new Error('Device token required'), { status: 403 });
        const body = await readJsonObject(request);
        exactKeys(body, ['requestReceiptId', 'scriptContentHash', 'artifactDescriptor', 'completedAt']);
        if (Object.prototype.hasOwnProperty.call(body, 'tenantId')) throw new Error('tenant selector is not accepted');
        const result = await artifactExecution.ingestResult({ tenantId: desktop.tenantId, subject: desktop.subject }, body);
        send(response, 200, JSON.stringify({ valid: true, ...result }));
      }
      catch (error) { send(response, error?.status === 403 ? 403 : error?.status === 404 ? 404 : error?.status === 409 ? 409 : error?.code === '42P01' ? 503 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ARTIFACT_RESULT_DEVICE_REQUIRED' : error?.status === 404 ? 'ARTIFACT_RESULT_UNKNOWN_REQUEST' : error?.status === 409 ? 'ARTIFACT_RESULT_CONFLICT' : error?.code === '42P01' ? 'ARTIFACT_RESULT_MIGRATION_PENDING' : 'ARTIFACT_RESULT_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_GUARD_FINDINGS_PATH) {
      try { const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await guard.listFindings(actor, requestUrl.searchParams.get('limit')) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.code === '42P01' ? 503 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'GUARD_MEMBERSHIP_REQUIRED' : error?.code === '42P01' ? 'GUARD_MIGRATION_PENDING' : 'GUARD_FINDINGS_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_GUARD_ACKS_PATH) {
      try { const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['fingerprint']); if (Object.prototype.hasOwnProperty.call(body, 'tenantId')) throw new Error('tenant selector is not accepted'); send(response, 200, JSON.stringify({ valid: true, ...await guard.ackFinding(actor, body.fingerprint) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.code === '42P01' ? 503 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'GUARD_MEMBERSHIP_REQUIRED' : error?.code === '42P01' ? 'GUARD_MIGRATION_PENDING' : 'GUARD_ACK_INVALID' })); }
      return true;
    }
    if (await handleEnvoyAblyRoute({ request, response, requestUrl, activeTenantActor, send, TenantAuthorizationError, readJson: readJsonObject })) return true;
    // Evidence reads, owner/admin-only.
    if (await handleEvidenceRoute({ request, response, requestUrl, evidence, activeTenantActor, send, TenantAuthorizationError })) return true;
    // Canvas, browser.
    if (await handleCanvasRoute({ request, response, requestUrl, pool, canvas, activeTenantActor, send, readJsonObject, exactKeys, TenantAuthorizationError })) return true;
    if (await handleBrowserRoute({ request, response, requestUrl, pool, activeTenantActor, send, readJsonObject, exactKeys, TenantAuthorizationError })) return true;
    // Icons.
    if (await handleAgentIconRoute({ request, response, requestUrl, pool, activeTenantActor, send, readJsonObject, exactKeys, TenantAuthorizationError })) return true;
    // Outbox test + per-tenant outbound destinations (Bite F). The
    // destination surface stores through the same vault adapter the
    // connector library uses; without one (no vault key configured)
    // those endpoints answer 503 and the test button is unaffected.
    if (await handleConnectorOutboundRoute({ request, response, requestUrl, pool, activeActor, send, readJsonObject, exactKeys, TenantAuthorizationError, credentials: providerVaultAdapter ?? undefined })) return true;
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_CONFIG_PATH) {
      try { if (requestUrl.searchParams.has('tenant_id') || requestUrl.searchParams.has('organization_id')) throw Object.assign(new Error('Organization selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.readPublishedConfig(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_SELECTOR_INVALID' : 'CORA_CONFIG_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_KNOWLEDGE_PATH) {
      try { if (requestUrl.searchParams.has('tenant_id') || requestUrl.searchParams.has('organization_id')) throw Object.assign(new Error('Organization selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.listKnowledgeSources(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_SELECTOR_INVALID' : 'CORA_KNOWLEDGE_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_KNOWLEDGE_QUERY_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const query = requestUrl.searchParams.get('q'); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.queryApprovedKnowledge(actor, query, requestUrl.searchParams.get('limit')) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_QUERY_INVALID' : 'CORA_KNOWLEDGE_QUERY_UNAVAILABLE' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_KNOWLEDGE_MANAGE_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeActor(request); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.listKnowledgeAdmin(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_KNOWLEDGE_ADMIN_REQUIRED' : error?.status === 400 ? 'CORA_KNOWLEDGE_SELECTOR_INVALID' : 'CORA_KNOWLEDGE_MANAGE_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_KNOWLEDGE_SOURCES_PATH) {
      try { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['canonicalUri', 'effectiveAt', 'expiresAt', 'provenance', 'publisher', 'sourceKey', 'title']); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.createKnowledgeSource(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_KNOWLEDGE_ADMIN_REQUIRED' : 'CORA_KNOWLEDGE_SOURCE_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_KNOWLEDGE_PACKS_PATH) {
      try { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['effectiveAt', 'expiresAt', 'packKey', 'provenance', 'sourceId', 'version']); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.createKnowledgePack(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_KNOWLEDGE_ADMIN_REQUIRED' : 'CORA_KNOWLEDGE_PACK_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_KNOWLEDGE_SNIPPETS_PATH) {
      try { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['citation', 'contentSha256', 'excerpt', 'expiresAt', 'packId', 'textReference']); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.createKnowledgeSnippet(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_KNOWLEDGE_ADMIN_REQUIRED' : 'CORA_KNOWLEDGE_SNIPPET_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_KNOWLEDGE_TRANSITION_PATH) {
      try { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['id', 'kind', 'lifecycle', 'reason']); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.transitionKnowledge(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_KNOWLEDGE_ADMIN_REQUIRED' : 'CORA_KNOWLEDGE_TRANSITION_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_USAGE_PATH) {
      try { if (requestUrl.searchParams.has('tenant_id') || requestUrl.searchParams.has('organization_id') || requestUrl.searchParams.has('plant_id')) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const detailAllowed = ['owner', 'admin'].includes(String(actor.role).toLowerCase()); const result = requestUrl.searchParams.has('limit') && detailAllowed ? await providerUsage.list(actor, requestUrl.searchParams.get('limit')) : await providerUsage.readSummary(actor); send(response, 200, JSON.stringify({ valid: true, ...result })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_USAGE_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_USAGE_SELECTOR_INVALID' : 'CORA_USAGE_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'PUT' && requestUrl.pathname === LIVE_ADMIN_CORA_USAGE_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['allocations', 'currency', 'hardLimitMinor', 'lowCostLimitMinor', 'period', 'policyState', 'softLimitMinor']); send(response, 200, JSON.stringify({ valid: true, ...await providerUsage.savePolicy(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_USAGE_POLICY_ADMIN_REQUIRED' : 'CORA_USAGE_POLICY_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_PREVIEW_PATH) {
      try { if (requestUrl.searchParams.has('tenant_id') || requestUrl.searchParams.has('organization_id') || requestUrl.searchParams.has('plant_id')) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const result = await workspacePreviews.list(actor, requestUrl.searchParams.get('limit')); send(response, 200, JSON.stringify({ valid: true, ...result })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_PREVIEW_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_PREVIEW_SELECTOR_INVALID' : 'CORA_PREVIEW_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_PREVIEW_PATH) {
      try { const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['department', 'idempotencyKey', 'intent', 'mode', 'templateId', 'title']); const result = await workspacePreviews.append(actor, body); send(response, 200, JSON.stringify({ valid: true, ...result })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_PREVIEW_MEMBERSHIP_REQUIRED' : 'CORA_PREVIEW_INTENT_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_TASKS_PATH) {
      try { if (requestUrl.searchParams.has('tenant_id') || requestUrl.searchParams.has('organization_id') || requestUrl.searchParams.has('plant_id')) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const result = await agentTasks.list(actor, requestUrl.searchParams.get('limit')); send(response, 200, JSON.stringify({ valid: true, ...result })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_TASK_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_TASK_SELECTOR_INVALID' : 'CORA_TASK_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_TASKS_PATH) {
      try { const actor = await activeTenantActor(request); const body = await readJsonObject(request); if (Object.keys(body).some((key) => !['contextRef', 'costCenter', 'department', 'goal', 'idempotencyKey', 'intent', 'taskType'].includes(key))) throw Object.assign(new Error('Request body has unexpected fields'), { status: 400 }); const result = await agentTasks.append(actor, body); send(response, 200, JSON.stringify({ valid: true, ...result })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_TASK_MEMBERSHIP_REQUIRED' : 'CORA_TASK_INTENT_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACTS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const result = await artifacts.list(actor, requestUrl.searchParams.get('limit')); send(response, 200, JSON.stringify({ valid: true, ...result })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_ARTIFACT_SELECTOR_INVALID' : 'CORA_ARTIFACT_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACTS_PATH) {
      try { const body = await readJsonObject(request); exactKeys(body, ['approvalReason', 'artifactType', 'department', 'idempotencyKey', 'objective', 'sourceRefs', 'stage', 'title']); const actor = body.stage === 'approval_requested' ? { ...(await activeActor(request)), sessionId: randomUUID(), requestId: randomUUID() } : await activeTenantActor(request); const result = await artifacts.append(actor, body); send(response, 200, JSON.stringify({ valid: true, ...result })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_APPROVAL_REQUIRED' : 'CORA_ARTIFACT_INTENT_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACT_SOURCES_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await artifactSources.list(actor, requestUrl.searchParams.get('limit')) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_SOURCE_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_ARTIFACT_SOURCE_SELECTOR_INVALID' : 'CORA_ARTIFACT_SOURCE_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACT_SOURCES_PATH) {
      try { const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['classification', 'effectiveAt', 'expiresAt', 'idempotencyKey', 'provenance', 'publisher', 'reference', 'sourceKey', 'title']); send(response, 200, JSON.stringify({ valid: true, ...await artifactSources.append(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_SOURCE_MEMBERSHIP_REQUIRED' : 'CORA_ARTIFACT_SOURCE_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACT_SOURCE_TRANSITION_PATH) {
      try { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['lifecycle', 'reason', 'sourceId']); send(response, 200, JSON.stringify({ valid: true, ...await artifactSources.transition({ ...actor, sessionId: randomUUID(), requestId: randomUUID() }, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_SOURCE_APPROVAL_REQUIRED' : 'CORA_ARTIFACT_SOURCE_TRANSITION_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACT_SOURCE_LINKS_PATH) {
      try { const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['artifactReceiptId', 'linkReason', 'idempotencyKey', 'sourceId']); send(response, 200, JSON.stringify({ valid: true, ...await artifactSources.link(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_SOURCE_MEMBERSHIP_REQUIRED' : 'CORA_ARTIFACT_SOURCE_LINK_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACT_SCRIPTS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const artifactReceiptId = requestUrl.searchParams.get('artifact_receipt_id'); if (!artifactReceiptId) throw Object.assign(new Error('artifact receipt is required'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await artifactScripts.list(actor, artifactReceiptId, requestUrl.searchParams.get('limit')) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_SCRIPT_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_ARTIFACT_SCRIPT_SELECTOR_INVALID' : 'CORA_ARTIFACT_SCRIPT_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACT_SCRIPTS_PATH) {
      try { const body = await readJsonObject(request); exactKeys(body, ['approvalReason', 'artifactReceiptId', 'idempotencyKey', 'scriptKind', 'sourceLinkReceiptIds', 'stage', 'text']); const actor = body.stage === 'approval_requested' ? { ...(await activeActor(request)), sessionId: randomUUID(), requestId: randomUUID() } : await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await artifactScripts.append(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_SCRIPT_APPROVAL_REQUIRED' : 'CORA_ARTIFACT_SCRIPT_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACT_EXECUTION_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const artifactReceiptId = requestUrl.searchParams.get('artifact_receipt_id'); if (!artifactReceiptId) throw Object.assign(new Error('artifact receipt is required'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await artifactExecution.list(actor, artifactReceiptId, requestUrl.searchParams.get('limit')) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_EXECUTION_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_ARTIFACT_EXECUTION_SELECTOR_INVALID' : 'CORA_ARTIFACT_EXECUTION_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_ARTIFACT_EXECUTION_PATH) {
      try { const body = await readJsonObject(request); exactKeys(body, ['approvalRef', 'artifactReceiptId', 'catalogEntryId', 'currency', 'estimatedAudioSeconds', 'estimatedCostMinor', 'estimatedImageUnits', 'estimatedRequestedTokens', 'estimatedVideoUnits', 'externalExecution', 'idempotencyKey', 'modality', 'model', 'provider', 'scriptReceiptId', 'sourceLinkReceiptIds', 'supersedesReceiptId']); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await artifactExecution.append(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_ARTIFACT_EXECUTION_APPROVAL_REQUIRED' : 'CORA_ARTIFACT_EXECUTION_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_APPROVALS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await approvals.list(actor, { status: requestUrl.searchParams.get('status'), requestKind: requestUrl.searchParams.get('request_kind'), limit: requestUrl.searchParams.get('limit') }) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_APPROVAL_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_APPROVAL_SELECTOR_INVALID' : 'CORA_APPROVAL_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_APPROVALS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['decision', 'idempotencyKey', 'reason', 'requestKind', 'requestReceiptId']); send(response, 200, JSON.stringify({ valid: true, ...await approvals.decide(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_APPROVAL_ADMIN_REQUIRED' : 'CORA_APPROVAL_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_CONNECTORS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const result = await connectorRegistrations.list(actor); send(response, 200, JSON.stringify({ valid: true, ...result, verifierStatus: readCommunicationConnectorStatus(env) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_CONNECTOR_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_CONNECTOR_SELECTOR_INVALID' : 'CORA_CONNECTOR_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'PUT' && requestUrl.pathname === LIVE_ADMIN_CORA_CONNECTORS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['allowedInboundChannels', 'enabled', 'lifecycle', 'provider', 'publicEndpointReady', 'secretReferenceName']); send(response, 200, JSON.stringify({ valid: true, ...await connectorRegistrations.save(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_CONNECTOR_ADMIN_REQUIRED' : 'CORA_CONNECTOR_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_PLUGINS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await pluginLister(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'PLUGIN_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'PLUGIN_SELECTOR_INVALID' : 'PLUGIN_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === SLASH_COMMANDS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await commandLister(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'COMMANDS_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'COMMANDS_SELECTOR_INVALID' : 'COMMANDS_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_PERSONAL_PREFERENCES_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await personalPreferences.read(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_PERSONAL_PREFERENCES_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_PERSONAL_PREFERENCES_SELECTOR_INVALID' : 'CORA_PERSONAL_PREFERENCES_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'PUT' && requestUrl.pathname === LIVE_ADMIN_CORA_PERSONAL_PREFERENCES_PATH) {
      try { const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['interruptMode', 'muted', 'turnMode', 'verbosity', 'volume', 'voiceProfile']); send(response, 200, JSON.stringify({ valid: true, ...await personalPreferences.save(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_PERSONAL_PREFERENCES_MEMBERSHIP_REQUIRED' : 'CORA_PERSONAL_PREFERENCES_INVALID' })); }
      return true;
    }

    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_ORGANIZATION_DATABASE_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await organizationDatabase.resolve(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 400 ? 'ORGANIZATION_DATABASE_SELECTOR_INVALID' : error?.status === 403 ? 'ORGANIZATION_DATABASE_MEMBERSHIP_REQUIRED' : 'ORGANIZATION_DATABASE_UNAVAILABLE' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_ORGANIZATION_MEMBERSHIPS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...organizationRoles.list ? await organizationRoles.list(actor) : organizationRoles.catalog() })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ORGANIZATION_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'ORGANIZATION_SELECTOR_INVALID' : 'ORGANIZATION_MEMBERSHIP_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_ORGANIZATION_READINESS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, readiness: await readOrganizationReadiness({ actor, organizationRoles, coraConfig, providerUsage, connectors: connectorRegistrations, workspaceLayout: workspaceLayout, auditEvents }) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ORGANIZATION_READINESS_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'ORGANIZATION_READINESS_SELECTOR_INVALID' : 'ORGANIZATION_READINESS_UNAVAILABLE' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_CAPABILITIES_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'provider', 'model'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority or route selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const configResult = await coraConfig.readPublishedConfig(actor); send(response, 200, JSON.stringify({ valid: true, explorer: buildCoraCapabilityExplorer({ configResult, admin: ['owner', 'admin'].includes(String(actor.role).toLowerCase()) }) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_CAPABILITY_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CORA_CAPABILITY_SELECTOR_INVALID' : 'CORA_CAPABILITY_UNAVAILABLE' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_ORGANIZATION_ROLE_PLAN_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['idempotencyKey', 'jobTitle', 'reason', 'subject']); send(response, 200, JSON.stringify({ valid: true, ...await organizationRoles.prepareRolePlan(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 409 ? 409 : error?.status === 404 ? 404 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ORGANIZATION_ROLE_ADMIN_REQUIRED' : error?.status === 409 ? 'ORGANIZATION_SELF_LOCKOUT' : error?.status === 404 ? 'ORGANIZATION_MEMBER_NOT_FOUND' : 'ORGANIZATION_ROLE_PLAN_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_ORGANIZATION_ROLE_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['idempotencyKey', 'jobTitle', 'reason', 'subject']); send(response, 200, JSON.stringify({ valid: true, ...await organizationRoles.applyRoleChange(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 409 ? 409 : error?.status === 404 ? 404 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ORGANIZATION_ROLE_ADMIN_REQUIRED' : error?.status === 409 ? 'ORGANIZATION_SELF_LOCKOUT' : error?.status === 404 ? 'ORGANIZATION_MEMBER_NOT_FOUND' : 'ORGANIZATION_ROLE_CHANGE_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_ORGANIZATION_ATTRIBUTE_RULES_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await tenantAttributeRules.list(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ORGANIZATION_ATTRIBUTE_RULES_ADMIN_REQUIRED' : error?.status === 400 ? 'ORGANIZATION_SELECTOR_INVALID' : 'ORGANIZATION_ATTRIBUTE_RULES_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_ORGANIZATION_ATTRIBUTE_RULES_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['actions', 'conditions', 'effect', 'reason', 'ruleId']); send(response, 200, JSON.stringify({ valid: true, ...await tenantAttributeRules.create(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 409 ? 409 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ORGANIZATION_ATTRIBUTE_RULES_ADMIN_REQUIRED' : error?.status === 409 ? 'ORGANIZATION_ATTRIBUTE_RULE_EXISTS' : 'ORGANIZATION_ATTRIBUTE_RULE_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_ORGANIZATION_ATTRIBUTE_RULE_DELETE_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['reason', 'ruleId']); send(response, 200, JSON.stringify({ valid: true, ...await tenantAttributeRules.remove(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 404 ? 404 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'ORGANIZATION_ATTRIBUTE_RULES_ADMIN_REQUIRED' : error?.status === 404 ? 'ORGANIZATION_ATTRIBUTE_RULE_NOT_FOUND' : 'ORGANIZATION_ATTRIBUTE_RULE_DELETE_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_LAYOUT_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await workspaceLayout.read(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'WORKSPACE_LAYOUT_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'WORKSPACE_LAYOUT_SELECTOR_INVALID' : 'WORKSPACE_LAYOUT_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_PROJECTS_PATH) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 });
        const actor = await activeTenantActor(request);
        send(response, 200, JSON.stringify({ valid: true, ...await workspaceProjects.list(actor) }));
      } catch (error) {
        send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'WORKSPACE_PROJECTS_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'WORKSPACE_PROJECTS_SELECTOR_INVALID' : 'WORKSPACE_PROJECTS_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_PROJECTS_PATH) {
      try {
        let actor;
        try { actor = await activeActor(request); } catch (error) {
          // A subject whose memberships carry no owner/admin role never
          // derives an admin actor; let the tenant deriver name their
          // workspace so the policy gate below refuses them with a
          // persisted DENY receipt instead of a bare deriver refusal.
          // The workspace-selection refusal (an admin of two workspaces
          // who presented no selection) is not this case and stands.
          if (error?.status !== 403 || !/Admin tenant membership required/u.test(error?.message ?? '')) throw error;
          actor = await activeTenantActor(request);
        }
        const authorization = authorizeTenantAction(actor, { action: 'workspace.project.write', tenantId: actor.tenantId });
        if (!authorization.allowed) {
          const receipt = await persistTenantActionDecision(pool, actor, authorization);
          send(response, 403, JSON.stringify({ valid: false, code: 'WORKSPACE_PROJECTS_ACTION_DENIED', receiptId: receipt.receiptId, authorization }));
          return true;
        }
        const body = await readJsonObject(request);
        exactKeys(body, ['defaultBranch', 'displayName', 'lifecycle', 'projectKey', 'sourceKind']);
        send(response, 200, JSON.stringify({ valid: true, authorization, ...await workspaceProjects.save(actor, body) }));
      } catch (error) {
        const status = error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 503 ? 503 : 400;
        send(response, status, JSON.stringify({ valid: false, code: status === 403 ? 'WORKSPACE_PROJECTS_ADMIN_REQUIRED' : status === 503 ? 'WORKSPACE_PROJECTS_AUTHORIZATION_RECEIPT_FAILED' : 'WORKSPACE_PROJECTS_INVALID' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_ACTIVE_PROJECT_PATH) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 });
        const actor = await activeTenantActor(request);
        send(response, 200, JSON.stringify({ valid: true, ...await workspaceProjects.getActiveProject(actor) }));
      } catch (error) {
        send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'WORKSPACE_ACTIVE_PROJECT_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'WORKSPACE_ACTIVE_PROJECT_INVALID' : 'WORKSPACE_ACTIVE_PROJECT_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_ACTIVE_PROJECT_PATH) {
      try {
        const actor = await activeTenantActor(request);
        const body = await readJsonObject(request);
        exactKeys(body, ['projectKey']);
        send(response, 200, JSON.stringify({ valid: true, ...await workspaceProjects.setActiveProject(actor, body) }));
      } catch (error) {
        const status = error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 404 ? 404 : error?.status === 409 ? 409 : error?.status === 503 ? 503 : 400;
        send(response, status, JSON.stringify({ valid: false, code: status === 403 ? 'WORKSPACE_ACTIVE_PROJECT_MEMBERSHIP_REQUIRED' : status === 404 ? 'WORKSPACE_ACTIVE_PROJECT_NOT_FOUND' : status === 409 ? 'WORKSPACE_ACTIVE_PROJECT_NOT_ACTIVE' : status === 503 ? 'WORKSPACE_ACTIVE_PROJECT_UNAVAILABLE' : 'WORKSPACE_ACTIVE_PROJECT_INVALID' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_REPO_BINDINGS_PATH) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 });
        const actor = await activeTenantActor(request);
        send(response, 200, JSON.stringify({ valid: true, ...await workspaceProjects.listRepoBindings(actor) }));
      } catch (error) {
        send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'WORKSPACE_REPO_BINDINGS_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'WORKSPACE_REPO_BINDINGS_INVALID' : 'WORKSPACE_REPO_BINDINGS_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_REPO_BINDINGS_PATH) {
      try {
        const actor = await activeActor(request);
        const body = await readJsonObject(request);
        exactKeys(body, ['installationId', 'projectKey', 'repoName', 'repoOwner']);
        send(response, 200, JSON.stringify({ valid: true, ...await workspaceProjects.bindRepo(actor, body) }));
      } catch (error) {
        const status = error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 404 ? 404 : error?.status === 503 ? 503 : 400;
        send(response, status, JSON.stringify({ valid: false, code: status === 403 ? 'WORKSPACE_REPO_BINDINGS_ADMIN_REQUIRED' : status === 404 ? 'WORKSPACE_REPO_BINDINGS_PROJECT_NOT_FOUND' : status === 503 ? 'WORKSPACE_REPO_BINDINGS_UNAVAILABLE' : 'WORKSPACE_REPO_BINDINGS_INVALID' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_RELEASE_PATH) {
      try {
        await activeTenantActor(request);
        if (!releaseCache.body || Date.now() - releaseCache.at > 10 * 60_000) {
          const upstream = await fetch('https://api.github.com/repos/helmianlabs/helmian/releases?per_page=3', { headers: { accept: 'application/vnd.github+json', 'user-agent': 'helmian-cloud' }, signal: AbortSignal.timeout(5000) });
          const list = upstream.ok ? await upstream.json() : [];
          releaseCache = { at: Date.now(), body: (Array.isArray(list) ? list : []).map((r) => ({ tag: r.tag_name, name: r.name, publishedAt: r.published_at, url: r.html_url, assets: (r.assets || []).map((a) => ({ name: a.name, downloads: a.download_count, url: a.browser_download_url })) })) };
        }
        send(response, 200, JSON.stringify({ valid: true, releases: releaseCache.body }));
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        send(response, denied ? 403 : 503, JSON.stringify({ valid: false, code: denied ? 'RELEASE_MEMBERSHIP_REQUIRED' : 'RELEASE_UNAVAILABLE' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === RELEASE_ROADMAP_PATH) {
      return handleReleaseRoadmapRoute({ request, response, activeTenantActor, send, TenantAuthorizationError });
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_OVERVIEW_PATH) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 });
        const actor = await activeTenantActor(request);
        const context = { tenantId: actor.tenantId, actorSubject: actor.subject, actorRole: actor.role, sessionId: actor.sessionId, requestId: actor.requestId };
        const overview = await withTenantTransaction(pool, context, async (client) => {
          const counts = (await CONSOLE_EXECUTORS.workspace_context(client, { tenant_id: actor.tenantId })).result;
          let console = { queued: 0, ran: 0 };
          try {
            const q = await client.query('select count(*) filter (where r.id is null)::int as queued, count(r.id)::int as ran from helmion.console_command_intents i left join helmion.console_command_runs r on r.tenant_id=i.tenant_id and r.intent_id=i.id where i.tenant_id=$1', [actor.tenantId]);
            console = q.rows[0] ?? console;
          } catch { /* runs table not migrated yet */ }
          return { counts, console };
        });
        const settings = {
          signIn: Boolean(env.HELMION_ADMIN_ISSUER && env.HELMION_ADMIN_CLIENT_ID),
          database: Boolean(env.HELMION_DATABASE_URL),
          coraProvider: env.HELMION_CORA_PROVIDER || null,
          consoleWorker: env.HELMION_CONSOLE_WORKER === '1',
          environment: env.HELMION_CLOUD_ENVIRONMENT || null,
          build: {
            version: env.HELMION_BUILD_VERSION || '0.1.0',
            runtime: 'Vercel serverless + Neon Postgres',
            region: 'us-west-2',
            clerkInstance: env.HELMION_CLERK_INSTANCE || null,
          },
        };
        send(response, 200, JSON.stringify({ valid: true, actor: { subject: actor.subject, tenantId: actor.tenantId, role: actor.role }, ...overview, settings }));
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        send(response, denied ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: denied ? 'OVERVIEW_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'OVERVIEW_SELECTOR_INVALID' : 'OVERVIEW_UNAVAILABLE' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CONSOLE_COMMANDS_PATH) {
      try {
        if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 });
        const actor = await activeTenantActor(request);
        send(response, 200, JSON.stringify({ valid: true, ...await consoleCommands.list(actor, requestUrl.searchParams.get('limit')) }));
      } catch (error) {
        send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CONSOLE_COMMANDS_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'CONSOLE_COMMANDS_SELECTOR_INVALID' : 'CONSOLE_COMMANDS_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CONSOLE_COMMANDS_PATH) {
      try {
        const actor = await activeTenantActor(request);
        const body = await readJsonObject(request);
        exactKeys(body, ['arguments', 'commandName', 'idempotencyKey', 'reason']);
        send(response, 200, JSON.stringify({ valid: true, ...await consoleCommands.append(actor, body) }));
      } catch (error) {
        send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CONSOLE_COMMANDS_MEMBERSHIP_REQUIRED' : 'CONSOLE_COMMANDS_INVALID' }));
      }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_PROVENANCE_PROFILE_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); send(response, 200, JSON.stringify({ valid: true, ...await provenanceProfile.read(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'PROVENANCE_PROFILE_MEMBERSHIP_REQUIRED' : error?.status === 400 ? 'PROVENANCE_PROFILE_SELECTOR_INVALID' : 'PROVENANCE_PROFILE_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'PUT' && requestUrl.pathname === LIVE_ADMIN_PROVENANCE_PROFILE_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, ['profile']); send(response, 200, JSON.stringify({ valid: true, ...await provenanceProfile.save(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'PROVENANCE_PROFILE_MEMBERSHIP_REQUIRED' : 'PROVENANCE_PROFILE_INVALID' })); }
      return true;
    }
    if (request.method === 'PUT' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_LAYOUT_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, Object.hasOwn(body, 'emojiMode') ? [...WORKSPACE_LAYOUT_KEYS, 'emojiMode'] : WORKSPACE_LAYOUT_KEYS); send(response, 200, JSON.stringify({ valid: true, ...await workspaceLayout.save(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'WORKSPACE_LAYOUT_MEMBERSHIP_REQUIRED' : 'WORKSPACE_LAYOUT_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_LAYOUT_RESET_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeTenantActor(request); const body = await readJsonObject(request); exactKeys(body, []); send(response, 200, JSON.stringify({ valid: true, ...await workspaceLayout.reset(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'WORKSPACE_LAYOUT_MEMBERSHIP_REQUIRED' : 'WORKSPACE_LAYOUT_RESET_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_ROLE_DEFAULTS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeActor(request); const scoped = { ...actor, ...actorContext(actor) }; send(response, 200, JSON.stringify({ valid: true, ...await workspaceLayout.readRoleDefaults(scoped) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'WORKSPACE_ROLE_DEFAULTS_ADMIN_REQUIRED' : error?.status === 400 ? 'WORKSPACE_ROLE_DEFAULTS_SELECTOR_INVALID' : 'WORKSPACE_ROLE_DEFAULTS_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'PUT' && requestUrl.pathname === LIVE_ADMIN_WORKSPACE_ROLE_DEFAULTS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id', 'subject', 'user_subject'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, Object.hasOwn(body, 'emojiMode') ? [...WORKSPACE_LAYOUT_KEYS, 'role', 'emojiMode'] : [...WORKSPACE_LAYOUT_KEYS, 'role']); const { role, ...layoutInput } = body; const scoped = { ...actor, ...actorContext(actor) }; send(response, 200, JSON.stringify({ valid: true, ...await workspaceLayout.saveRoleDefault(scoped, role, layoutInput) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'WORKSPACE_ROLE_DEFAULTS_ADMIN_REQUIRED' : 'WORKSPACE_ROLE_DEFAULTS_INVALID' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_CONFIGS_PATH) {
      try { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['config', 'reason', 'provenance']); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.createDraft(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_CONFIG_ADMIN_REQUIRED' : 'CORA_CONFIG_DRAFT_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_CORA_CONFIGS_PATH) {
      try { if (['tenant_id', 'organization_id', 'plant_id', 'facility_id'].some((key) => requestUrl.searchParams.has(key))) throw Object.assign(new Error('authority selector is not accepted'), { status: 400 }); const actor = await activeActor(request); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.listConfigs(actor) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : error?.status === 400 ? 400 : 503, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_CONFIG_ADMIN_REQUIRED' : error?.status === 400 ? 'CORA_CONFIG_SELECTOR_INVALID' : 'CORA_CONFIG_HISTORY_READ_FAILED' })); }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_CORA_TRANSITION_PATH) {
      try { const actor = await activeActor(request); const body = await readJsonObject(request); exactKeys(body, ['id', 'lifecycle', 'reason']); send(response, 200, JSON.stringify({ valid: true, ...await coraConfig.transition(actor, body) })); }
      catch (error) { send(response, error?.status === 403 || error instanceof TenantAuthorizationError ? 403 : 400, JSON.stringify({ valid: false, code: error?.status === 403 ? 'CORA_CONFIG_ADMIN_REQUIRED' : 'CORA_CONFIG_TRANSITION_INVALID' })); }
      return true;
    }
    if (request.method === 'GET' && requestUrl.pathname === LIVE_ADMIN_ACTION_POLICY_PATH) {
      try {
        const actor = await activeActor(request);
        const policy = await readAdminActionPolicy(pool, actorContext(actor));
        noteAttempt('admin_action_policy_read', 'allowed');
        send(response, 200, JSON.stringify({ valid: true, policy, allowedActions: HELMIAN_ACTION_TOOL_NAMES }), 'application/json; charset=utf-8', { etag: policyEtag(policy.version) });
      } catch (error) {
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        noteAttempt('admin_action_policy_read', denied ? 'denied' : 'failed', denied ? 'membership' : 'database');
        send(response, denied ? 403 : 503, JSON.stringify({ valid: false, code: denied ? 'ADMIN_MEMBERSHIP_REQUIRED' : 'ADMIN_DATABASE_READ_FAILED' }));
      }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_ACTION_POLICY_PREVIEW_PATH) {
      let actor = null;
      try {
        actor = await activeActor(request);
        const body = await readJsonObject(request);
        exactKeys(body, ['enabledActions']);
        const enabledActions = normalizeEnabledActionNames(body.enabledActions);
        const version = expectedVersion(request);
        const current = await readAdminActionPolicy(pool, actorContext(actor));
        if (current.version !== version) throw new ActionPolicyConflictError(current.version);
        prunePreviews();
        if (pendingPreviews.size >= MAX_PENDING_PREVIEWS) throw Object.assign(new Error('Preview capacity reached'), { status: 503, code: 'ACTION_POLICY_PREVIEW_CAPACITY' });
        const previewId = randomUUID();
        const preview = {
          previewId,
          tenantId: actor.tenantId,
          subject: actor.subject,
          role: actor.role,
          expectedVersion: version,
          enabledActions,
          expiresAt: Date.now() + PREVIEW_TTL_MS,
        };
        await auditActionPolicyAttempt(pool, actorContext(actor), {
          decision: 'ALLOW',
          actionType: 'admin.action_policy.preview',
          beforePolicy: current,
          afterPolicy: { version: current.version, enabledActions },
          reason: 'preview_created',
        });
        pendingPreviews.set(previewId, preview);
        noteAttempt('admin_action_policy_preview', 'allowed');
        send(response, 200, JSON.stringify({
          valid: true,
          preview: {
            previewId,
            from: current.enabledActions,
            to: enabledActions,
            effect: 'next_signed_session',
            scope: 'all_signed_aimforge_tenants',
            expiresInSeconds: PREVIEW_TTL_MS / 1000,
          },
        }), 'application/json; charset=utf-8', { etag: policyEtag(version) });
      } catch (error) {
        const conflict = error instanceof ActionPolicyConflictError;
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        const status = conflict ? 409 : denied ? 403 : error?.status ?? (error instanceof TypeError ? 400 : 503);
        const code = conflict ? 'ACTION_POLICY_VERSION_CONFLICT' : denied ? 'ADMIN_MEMBERSHIP_REQUIRED' : error?.code ?? (error instanceof TypeError ? 'ACTION_POLICY_INPUT_INVALID' : 'ADMIN_DATABASE_WRITE_FAILED');
        if (actor && status < 500) {
          await auditActionPolicyAttempt(pool, actorContext(actor), {
            decision: 'DENY', actionType: 'admin.action_policy.preview', reason: code,
          }).catch(() => {});
        }
        noteAttempt('admin_action_policy_preview', status < 500 ? 'denied' : 'failed', code);
        send(response, status, JSON.stringify({ valid: false, code, ...(conflict ? { currentVersion: error.currentVersion } : {}) }));
      }
      return true;
    }
    if (request.method === 'POST' && requestUrl.pathname === LIVE_ADMIN_ACTION_POLICY_CONFIRM_PATH) {
      let actor = null;
      try {
        actor = await activeActor(request);
        const body = await readJsonObject(request);
        exactKeys(body, ['previewId']);
        const previewId = String(body.previewId ?? '');
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(previewId)) throw Object.assign(new Error('previewId is invalid'), { status: 400, code: 'ACTION_POLICY_INPUT_INVALID' });
        const version = expectedVersion(request);
        prunePreviews();
        const preview = pendingPreviews.get(previewId);
        if (!preview || preview.tenantId !== actor.tenantId || preview.subject !== actor.subject
          || preview.role !== actor.role || preview.expectedVersion !== version) {
          throw Object.assign(new Error('Preview is missing, expired, or belongs to another actor'), { status: 409, code: 'ACTION_POLICY_PREVIEW_INVALID' });
        }
        pendingPreviews.delete(previewId);
        const policy = await updateAdminActionPolicy(pool, actorContext(actor), {
          expectedVersion: version,
          enabledActions: preview.enabledActions,
        });
        noteAttempt('admin_action_policy_confirm', 'allowed');
        send(response, 200, JSON.stringify({ valid: true, policy }), 'application/json; charset=utf-8', { etag: policyEtag(policy.version) });
      } catch (error) {
        const conflict = error instanceof ActionPolicyConflictError;
        const denied = error?.status === 403 || error instanceof TenantAuthorizationError;
        const status = conflict ? 409 : denied ? 403 : error?.status ?? (error instanceof TypeError ? 400 : 503);
        const code = conflict ? 'ACTION_POLICY_VERSION_CONFLICT' : denied ? 'ADMIN_MEMBERSHIP_REQUIRED' : error?.code ?? (error instanceof TypeError ? 'ACTION_POLICY_INPUT_INVALID' : 'ADMIN_DATABASE_WRITE_FAILED');
        if (actor && status < 500 && !conflict) {
          await auditActionPolicyAttempt(pool, actorContext(actor), {
            decision: 'DENY', actionType: 'admin.action_policy.confirm', reason: code,
          }).catch(() => {});
        }
        noteAttempt('admin_action_policy_confirm', status < 500 ? 'denied' : 'failed', code);
        send(response, status, JSON.stringify({ valid: false, code, ...(conflict ? { currentVersion: error.currentVersion } : {}) }));
      }
      return true;
    }
    const adminPath = requestUrl.pathname === '/admin' || requestUrl.pathname.startsWith('/admin/');
    const adminApiPath = requestUrl.pathname === '/api/admin' || requestUrl.pathname.startsWith('/api/admin/');
    if (adminPath || adminApiPath) {
      const methodAllowed = request.method === 'GET';
      send(response, methodAllowed ? 404 : 405, JSON.stringify({ valid: false, code: methodAllowed ? 'CLOUD_ADMIN_ROUTE_NOT_FOUND' : 'CLOUD_ADMIN_METHOD_NOT_ALLOWED' }), 'application/json; charset=utf-8', methodAllowed ? {} : { allow: 'GET, POST' });
      return true;
    }
    return false;
  }

  return Object.freeze({
    handler,
    resolveActionPolicy: () => resolvePlatformActionPolicy(pool),
    appendProviderUsage: (actor, input) => providerUsage.append(actor, input),
    appendWorkspacePreview: (actor, input) => workspacePreviews.append(actor, input),
    appendAgentTask: (actor, input) => agentTasks.append(actor, input),
    appendArtifactStudio: (actor, input) => artifacts.append(actor, input),
    appendArtifactSource: (actor, input) => artifactSources.append(actor, input),
    linkArtifactSource: (actor, input) => artifactSources.link(actor, input),
    appendArtifactScript: (actor, input) => artifactScripts.append(actor, input),
    appendArtifactExecution: (actor, input) => artifactExecution.append(actor, input),
    readPersonalPreferences: (actor) => personalPreferences.read(actor),
    savePersonalPreferences: (actor, input) => personalPreferences.save(actor, input),
    resolveOrganizationDatabase: (actor) => organizationDatabase.resolve(actor),
    resolvePublishedCoraSessionConfig: (signedContext) => resolvePublishedCoraSessionConfig({ repository: coraConfig, signedContext }),
    claimAgentTask: (workerActor, input) => agentTasks.claimPrepared(workerActor, input),
    startConsoleWorker: (options = {}) => createConsoleCommandWorker({ pool, ...options }).start(options),
    close: () => ownsPool ? pool.end() : Promise.resolve(),
  });
}

export async function startLiveHelmianCloudAdmin({ host = '127.0.0.1', port = 7431, env = process.env } = {}) {
  const live = await createLiveHelmianCloudAdminHandler({ env });
  const server = createServer((request, response) => {
    void live.handler(request, response).then((handled) => { if (!handled) send(response, 404, JSON.stringify({ valid: false, code: 'CLOUD_ADMIN_ROUTE_NOT_FOUND' })); }).catch(() => send(response, 500, JSON.stringify({ valid: false, code: 'CLOUD_ADMIN_INTERNAL_ERROR' })));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  return { url: `http://${host}:${address.port}`, close: async () => { await live.close(); return new Promise((resolve) => server.close(resolve)); } };
}
