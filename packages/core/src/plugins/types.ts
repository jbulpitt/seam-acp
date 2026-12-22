import type { CompletedFence } from "../core/fence-stream.js";
import type { Logger } from "../lib/logger.js";
import type { SlashContribution } from "./slash-registry.js";
import type { McpContribution } from "./mcp-registry.js";
import type { ComponentContribution } from "./component-registry.js";
import type { IdentityContribution } from "./identity-registry.js";
import type { PluginStorage } from "./storage.js";
import type { JobContribution } from "./job-registry.js";
import type { TurnActivityContribution } from "./turn-activity-registry.js";
import type { StatusCardContribution } from "./status-card-registry.js";
import type { ConfigKeyContribution } from "./config-key-registry.js";

export const PLUGIN_API_VERSION = 1;

export interface PluginContext {
  logger: Pick<Logger, "info" | "warn" | "error" | "child">;
  config: unknown;
  storage?: PluginStorage;
}

export interface FenceOutput {
  sendText(text: string): Promise<void>;
  sendImage?: (url: string) => Promise<void>;
  sendFile?: (file: { data: Buffer; filename: string; mimeType: string }) => Promise<void>;
  fallback(notice?: string): Promise<void>;
}

export interface FenceInvocation {
  fence: Readonly<CompletedFence>;
  counter: number;
  notice?: string;
  output: FenceOutput;
}

export interface FenceContribution {
  tag: string;
  aliases?: readonly string[];
  instruction: string;
  handle(invocation: FenceInvocation, context: PluginContext): Promise<void>;
}

export interface Plugin {
  id: string;
  apiVersion: typeof PLUGIN_API_VERSION;
  builtin: true;
  internal?: boolean;
  validateConfig?(config: unknown): unknown;
  activate?(context: PluginContext): void | Promise<void>;
  dispose?(): void | Promise<void>;
  contributions: {
    fences?: readonly FenceContribution[];
    slash?: readonly SlashContribution[];
    mcp?: readonly McpContribution[];
    components?: readonly ComponentContribution[];
    identity?: readonly IdentityContribution[];
    jobs?: readonly JobContribution[];
    turnActivity?: readonly TurnActivityContribution[];
    statusCards?: readonly StatusCardContribution[];
    configKeys?: readonly ConfigKeyContribution[];
  };
}

export interface BuiltinPlugin {
  id: string;
  load(): Promise<Plugin>;
}
