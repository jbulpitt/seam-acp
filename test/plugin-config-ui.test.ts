import fs from "node:fs";
import type { AttachmentBuilder } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionConfigState } from "../packages/core/src/core/types.js";
import { buildSlashRegistrationBody } from "../packages/core/src/platforms/discord/commands.js";
import { classifyDiscordInteraction } from "../packages/core/src/platforms/discord/adapter.js";
import { DRAFT_IDLE_TTL_MS, parseCustomId } from "../packages/core/src/platforms/discord/config-editor.js";
import { discordError, SyntheticInteraction } from "../packages/core/src/platforms/discord/synthetic-interaction.js";
import { namingFixture, NAMING_PARENT } from "./plugin-naming-fixture.js";

const THREAD = "100000000000000002";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(options: Parameters<typeof namingFixture>[0] = {}) {
  const h = await namingFixture(options);
  cleanups.push(h.close);
  await h.create(THREAD);
  fs.writeFileSync(h.config.CHANNEL_PRESETS_FILE!, JSON.stringify({ channels: { [NAMING_PARENT]: { role: { value: "worker" }, locked: options.locked ?? false } } }));
  (h.orchestrator as any).renderer = { codeBlock: (text: string, language: string) => `\`\`\`${language}\n${text}\n\`\`\`` };
  const panels: any[] = [];
  const ports = (h.orchestrator as any).configUi.ui.ports;
  ports.transport.sendPanel = vi.fn(async (_channel: unknown, panel: unknown) => { panels.push(panel); return { id: `panel-${panels.length}` }; });
  ports.transport.editPanel = vi.fn(async (_message: unknown, panel: unknown) => { panels.push(panel); });
  return { ...h, ports, panels };
}

function interaction(sub: string, values: Record<string, string | number | boolean> = {}, user = "admin") {
  const i = {
    commandName: "seam", channelId: THREAD, channel: { isThread: () => true, parentId: NAMING_PARENT }, user: { id: user, username: user, displayName: user },
    options: { getSubcommand: () => sub, getSubcommandGroup: () => "config", getString: (name: string) => typeof values[name] === "string" ? values[name] : null,
      getBoolean: (name: string) => typeof values[name] === "boolean" ? values[name] : null, getInteger: (name: string) => typeof values[name] === "number" ? values[name] : null },
    deferred: false, replied: false, ephemeral: true,
    reply: vi.fn(async (_payload: unknown) => {}), deferReply: vi.fn(async () => { i.deferred = true; }), editReply: vi.fn(async (_payload: unknown) => {}),
  };
  return i;
}

function configShowInteraction() {
  type Payload = { content?: string; files?: AttachmentBuilder[] };
  const payloads: Payload[] = [];
  const deliver = (payload: Payload) => {
    if ((payload.content?.length ?? 0) > 2000) {
      throw discordError(50035, "Invalid Form Body\ncontent[BASE_TYPE_MAX_LENGTH]: Must be 2000 or fewer in length.");
    }
    payloads.push(payload);
  };
  const message = { id: "config-reply", edit: vi.fn(), delete: vi.fn(async () => {}) };
  message.edit.mockImplementation(async (payload: Payload) => { deliver(payload); return message; });
  const send = vi.fn(async (payload: Payload) => { deliver(payload); return message; });
  const native = new SyntheticInteraction(
    { kind: "slash", channelId: THREAD, command: "seam", subcommandGroup: "config", subcommand: "show" },
    {
      client: {} as never,
      channel: { id: THREAD, parentId: NAMING_PARENT, isThread: () => true, send } as never,
      user: { id: "admin", username: "admin" } as never,
      member: null,
    },
  );
  return { native, payloads, send, message };
}

function saveConfig(h: Awaited<ReturnType<typeof fixture>>, config: SessionConfigState): string {
  const record = h.store.getByChannel("discord", THREAD)!;
  const configJson = h.store.writeConfig(config);
  h.store.upsert({ ...record, configJson });
  return configJson;
}

function expectEphemeralConfigReply(i: ReturnType<typeof configShowInteraction>) {
  expect(i.native.ephemeral).toBe(true);
  expect(i.native.transcript).toEqual([
    expect.objectContaining({ op: "deferReply", ephemeral: true }),
    expect.objectContaining({ op: "editReply", ephemeral: true }),
  ]);
  expect(i.send).toHaveBeenCalledTimes(1);
  expect(i.message.edit).not.toHaveBeenCalled();
  expect(i.payloads[0]!.content!.length).toBeLessThanOrEqual(2000);
}

function component(customId: string, user = "admin", fields?: Record<string, string>) {
  return {
    kind: fields ? "modal" as const : "button" as const, customId, userId: user, userName: user,
    channel: { platform: "discord", id: THREAD, parentId: NAMING_PARENT }, messageId: "panel-1", fields,
    replyEphemeral: vi.fn(async (_text: string) => {}), followUpEphemeral: vi.fn(async (_text: string) => {}), deferUpdate: vi.fn(async () => {}), showModal: vi.fn(async () => {}),
  };
}

describe("config UI built-in", () => {
  it("disables Codex Fast until the live current model advertises it, with its actual reason", async () => {
    const h = await fixture({ profileCapabilities: { codex: {
      fastMode: { configId: "fast-mode", onValue: "on", offValue: "off", applicationMode: "live" },
    } } });
    const live = { getFastModeAvailability: () => ({ available: false, reason: 'The live codex/gpt-normal session does not advertise "fast-mode".' }) };
    vi.spyOn(h.router, "getRuntime").mockReturnValue(live as never);
    await h.orchestrator.handleSlashInteraction(interaction("edit") as never);
    const panel = h.panels.at(-1);
    expect(panel.actions.flat().find((action: any) => action.label === "Fast").disabled).toBe(true);
    expect(panel.fields.find((field: any) => field.name === "Fast").value).toContain('does not advertise "fast-mode"');
  });
  it("owns the four slash leaves and persistent button/select/modal namespace", async () => {
    const h = await fixture();
    const group = buildSlashRegistrationBody(h.host.slash).find(c => c.name === "seam")!.options!.find(g => g.name === "config")!;
    for (const name of ["show", "edit", "set", "audit"]) {
      expect((group as any).options.filter((leaf: any) => leaf.name === name)).toHaveLength(1);
      expect(h.host.slash.get("seam", "config", name)).toMatchObject({ authorization: "user", access: { kind: ["show", "audit"].includes(name) ? "read-only" : "mutating" } });
    }
    for (const kind of ["button", "select", "modal"] as const) {
      expect(h.host.components.classify("seam-cfg-edit:old:save", kind)).toBe("persistent");
      expect(classifyDiscordInteraction({ customId: "seam-cfg-edit:old:save", isChatInputCommand: () => false, isButton: () => kind === "button", isStringSelectMenu: () => kind === "select", isModalSubmit: () => kind === "modal" }, h.host.components)).toBe("plugin-component");
    }
    expect(h.host.slash.get("seam", "config", "set")!.autocomplete!.map(choice => choice.option)).toEqual(["agent", "model", "effort", "repo", "role", "permissions", "card", "gif", "queue-mode"]);
  });

  it("saves the real modal draft once through the authenticated component path", async () => {
    const h = await fixture();
    await h.orchestrator.handleSlashInteraction(interaction("edit") as never);
    const draft = h.panels.at(-1);
    const id = parseCustomId(draft.actions.flat().find((action: any) => action.customId?.endsWith(":role")).customId)!.draftId;
    const stranger = component(`seam-cfg-edit:${id}:role-save`, "other", { role: "wrong" });
    await h.component(stranger);
    expect(stranger.replyEphemeral).toHaveBeenCalledWith("This editor isn't yours.");
    await h.component(component(`seam-cfg-edit:${id}:role-save`, "admin", { role: "qa" }));
    await h.component(component(`seam-cfg-edit:${id}:save`));
    expect(h.store.listConfigMutations()).toHaveLength(1);
    expect(h.store.listConfigMutations()[0]).toMatchObject({ actorId: "admin", actorName: "admin" });
    expect(h.config.threadPresets.get(THREAD)?.role?.value).toBe("qa");
    expect(h.panels.at(-1).footer).toMatch(/saved/i);
  });

  it.each(["json", "fields"])("keeps waiting text through the real config facade for a busy %s save", async kind => {
    const h = await fixture({ profileCapabilities: { codex: { effort: { mechanism: "meta", levels: ["low", "high"] } } } });
    const record = h.store.getByChannel("discord", THREAD)!;
    const runtime = { busy: true, getSessionInfo: () => ({ sessionId: "running-context" }) };
    (h.router as any).runtimes.set(record.id, runtime);
    try {
      const i = interaction("set", kind === "json" ? { json: '{"reasoningEffort":"high"}' } : { effort: "high" });
      await h.orchestrator.handleSlashInteraction(i as never);
      const payload = i.editReply.mock.calls.at(-1)?.[0] as any;
      expect(payload?.content).toContain("applies when the current reply finishes");
      expect(h.router.hasPendingRuntimeTransition(record.id)).toBe(true);
      expect(h.router.getRuntime(record.id)).toBe(runtime);
      expect(h.store.readConfig(h.store.get(record.id)!).reasoningEffort).toBe("high");
    } finally { (h.router as any).runtimes.delete(record.id); }
  });

  it("keeps show, set and audit output on the registry dispatch path", async () => {
    const h = await fixture();
    const set = interaction("set", { agent: "codex@local", role: "qa" });
    await h.orchestrator.handleSlashInteraction(set as never);
    expect(set.deferReply).toHaveBeenCalledTimes(1);
    expect((set.editReply.mock.calls.at(-1)?.[0] as any).content).toContain("Updated `agent`, `role`. Effective: agent `codex`, model `gpt-6.1-sol`");
    const show = interaction("show");
    await h.orchestrator.handleSlashInteraction(show as never);
    expect((show.editReply.mock.calls[0]![0] as any).content).toContain('"role": "qa"');
    const audit = interaction("audit");
    await h.orchestrator.handleSlashInteraction(audit as never);
    expect((audit.editReply.mock.calls[0]![0] as any).embeds[0].toJSON().title).toBe("📜 Config audit");
    const detail = interaction("audit", { entry: h.store.listConfigMutations()[0]!.id });
    await h.orchestrator.handleSlashInteraction(detail as never);
    expect((detail.editReply.mock.calls[0]![0] as any).embeds[0].toJSON().title).toBe("📜 Config mutation");
  });

  it("shows compact config inline through the ephemeral synthetic Discord reply", async () => {
    const h = await fixture();
    const config = { model: "gpt-6.1-sol", reasoningEffort: "high" };
    const before = saveConfig(h, config);
    const i = configShowInteraction();
    await h.orchestrator.handleSlashInteraction(i.native as never);
    expectEphemeralConfigReply(i);
    expect(i.native.transcript[1]!.content).toBe(`Messages while busy: \`interrupt\` (default).\n\`\`\`json\n${JSON.stringify(config, null, 2)}\n\`\`\``);
    expect(i.payloads[0]!.files).toBeUndefined();
    expect(h.store.getByChannel("discord", THREAD)!.configJson).toBe(before);
    expect(h.store.listConfigMutations()).toEqual([]);
  });

  it("delivers the complete Unicode config attachment instead of an oversized Discord message", async () => {
    const h = await fixture();
    const tail = "終端 🧪 literal-tail-1114";
    const config = {
      model: "gpt-6.1-sol",
      codexModes: {
        sessionId: "owned-fixture-session", currentModeId: "ordinary",
        availableModes: [{ id: "ordinary", name: `${'設定 🌍 café e\u0301\n"quoted" \\ path '.repeat(100)}${tail}` }],
      },
    };
    const before = saveConfig(h, config);
    const json = JSON.stringify(config, null, 2);
    expect(json.length).toBeGreaterThan(2000);
    const i = configShowInteraction();
    await h.orchestrator.handleSlashInteraction(i.native as never);
    expectEphemeralConfigReply(i);
    expect(i.payloads[0]!.content).toContain("config.json");
    expect(i.payloads[0]!.content!.length).toBeLessThan(200);
    expect(i.payloads[0]!.files).toHaveLength(1);
    const file = i.payloads[0]!.files![0]!;
    expect(file.name).toBe("config.json");
    expect(Buffer.isBuffer(file.attachment)).toBe(true);
    expect(file.attachment).toEqual(Buffer.from(json, "utf8"));
    const text = (file.attachment as Buffer).toString("utf8");
    expect(text).toContain(tail);
    expect(JSON.parse(text)).toEqual(config);
    expect(h.store.getByChannel("discord", THREAD)!.configJson).toBe(before);
    expect(h.store.listConfigMutations()).toEqual([]);
  });

  it.each([1800, 1801])("budgets the complete fenced config at %i characters", async length => {
    const h = await fixture();
    const summary = "Messages while busy: `interrupt` (default).\n";
    const empty = summary + `\`\`\`json\n${JSON.stringify({ mode: "" }, null, 2)}\n\`\`\``;
    const config = { mode: "x".repeat(length - empty.length) };
    const json = JSON.stringify(config, null, 2);
    const fenced = summary + `\`\`\`json\n${json}\n\`\`\``;
    expect(fenced).toHaveLength(length);
    expect(json.length).toBeLessThan(1800);
    const before = saveConfig(h, config);
    const i = configShowInteraction();
    await h.orchestrator.handleSlashInteraction(i.native as never);
    expectEphemeralConfigReply(i);
    if (length === 1800) {
      expect(i.native.transcript[1]!.content).toBe(fenced);
      expect(i.payloads[0]!.files).toBeUndefined();
    } else {
      expect(i.payloads[0]!.files).toHaveLength(1);
      expect(i.payloads[0]!.files![0]!.name).toBe("config.json");
      expect(i.payloads[0]!.files![0]!.attachment).toEqual(Buffer.from(json, "utf8"));
    }
    expect(h.store.getByChannel("discord", THREAD)!.configJson).toBe(before);
    expect(h.store.listConfigMutations()).toEqual([]);
  });

  it("keeps kernel lock/participant gates ahead of plugin commands", async () => {
    const h = await fixture({ admins: new Set(["admin"]), locked: true, participant: "other" });
    const edit = interaction("edit", {}, "other");
    await h.orchestrator.handleSlashInteraction(edit as never);
    expect(edit.editReply).toHaveBeenCalledTimes(1);
    expect(h.ports.transport.sendPanel).not.toHaveBeenCalled();
    expect(h.store.listConfigMutations()).toEqual([]);
  });

  it("resumes a pre-restart unsaved draft with its owner and the same save audit", async () => {
    const h = await fixture();
    await h.orchestrator.handleSlashInteraction(interaction("edit") as never);
    const customId = h.panels.at(-1).actions.flat().find((action: any) => action.customId?.endsWith(":save")).customId;
    const id = parseCustomId(customId)!.draftId;
    await h.component(component(`seam-cfg-edit:${id}:role-save`, "admin", { role: "qa" }));
    const before = (h.orchestrator as any).configUi.ui.configEditor.get(id);
    const restarted = await fixture({ store: h.store, directory: h.directory });
    expect((restarted.orchestrator as any).configUi.ui.configEditor.get(id)).toEqual(before);
    const stranger = component(customId, "other");
    await restarted.component(stranger);
    expect(stranger.replyEphemeral).toHaveBeenCalledWith("This editor isn't yours.");
    await restarted.component(component(customId));
    expect(h.config.threadPresets.get(THREAD)?.role?.value).toBeUndefined();
    expect(restarted.config.threadPresets.get(THREAD)?.role?.value).toBe("qa");
    expect(h.store.listConfigMutations()).toHaveLength(1);
    expect(h.store.listConfigMutations()[0]).toMatchObject({ actorId: "admin", actorName: "admin" });
    expect(restarted.panels.at(-1).footer).toMatch(/saved/i);
    expect(JSON.parse(fs.readFileSync(`${h.directory}/plugins/config-ui/drafts.json`, "utf8"))).toEqual([]);
  });

  it("still expires an idle restored draft through the same persistent card route", async () => {
    const h = await fixture();
    await h.orchestrator.handleSlashInteraction(interaction("edit") as never);
    const customId = h.panels.at(-1).actions.flat().find((action: any) => action.customId?.endsWith(":save")).customId;
    const id = parseCustomId(customId)!.draftId;
    const draft = (h.orchestrator as any).configUi.ui.configEditor.get(id);
    const clock = vi.spyOn(Date, "now").mockReturnValue(draft.updatedAt + DRAFT_IDLE_TTL_MS + 1);
    try {
      const restarted = await fixture({ store: h.store, directory: h.directory });
      const click = component(customId); await restarted.component(click);
      expect(restarted.panels.at(-1)).toMatchObject({ footer: "draft expired", actions: [] });
      expect(h.store.listConfigMutations()).toEqual([]);
      expect(JSON.parse(fs.readFileSync(`${h.directory}/plugins/config-ui/drafts.json`, "utf8"))).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it("a failed UI contribution leaves sibling plugin and kernel work available", async () => {
    const h = await fixture();
    h.ports.readConfig = () => { throw new Error("real config read failure"); };
    const broken = interaction("show");
    await expect(h.orchestrator.handleSlashInteraction(broken as never)).rejects.toThrow("real config read failure");
    const naming = interaction("rename");
    naming.commandName = "seamadmin";
    naming.options.getSubcommandGroup = () => "naming";
    await h.orchestrator.handleSlashInteraction(naming as never);
    expect(naming.editReply).toHaveBeenCalled();
    const audit = interaction("audit");
    await h.orchestrator.handleSlashInteraction(audit as never);
    expect(audit.editReply).toHaveBeenCalledTimes(1);
  });
});
