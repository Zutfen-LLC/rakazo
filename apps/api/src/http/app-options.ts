import type {
  AgentContextStrategy,
  AgentRuntime,
  BillingProvider,
  BrowserProvider,
  ConnectorProvider,
  MessagingSurface,
  NotificationProvider,
  RealtimeFanout,
  SandboxProvider,
  TransactionalEmailProvider,
  WebProvider,
} from "@rakazo/adapter-kit";
import type {
  ExternalExecutionTarget,
  PluginRepoFetcher,
  PluginTextReader,
  RemoteConnectorDependencies,
  UserDeviceGateway,
} from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import type { Logger } from "@rakazo/logging";
import type { AppEnv } from "../env.js";

export type AppOverrides = Partial<AppEnv> & {
  externalExecutionTargets?: (prisma: PrismaClient) => Promise<readonly ExternalExecutionTarget[]>;
  prisma?: PrismaClient;
  realtime?: RealtimeFanout;
  sandbox?: SandboxProvider;
  /** Test-only connector providers registered beside the configured ones. */
  connectors?: ConnectorProvider[];
  messaging?: MessagingSurface;
  email?: TransactionalEmailProvider;
  notifications?: NotificationProvider;
  billing?: BillingProvider;
  remoteConnectors?: RemoteConnectorDependencies;
  pluginRepoFetcher?: PluginRepoFetcher;
  pluginMarketplaceRead?: PluginTextReader;
  modelConnectionFetch?: typeof fetch;
  logger?: Logger;
  runtime?: AgentRuntime;
  contextStrategy?: AgentContextStrategy;
  /** Test-only stand-in for desktops connected to this server. */
  userDevices?: UserDeviceGateway;
  /** Test-only present moment the agent is told. */
  now?: () => Date;
  /** Test-only web search and fetch. */
  web?: WebProvider;
  /** Test-only page browser. */
  browser?: BrowserProvider;
};
