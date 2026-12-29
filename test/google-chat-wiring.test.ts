import { afterEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { tmpdir } from "node:os";
import { GoogleChatAdapter } from "../packages/core/src/platforms/google-chat/adapter.js";
import { multiplexChatAdapters } from "../packages/core/src/platforms/google-chat/multiplex.js";
import { GoogleDriveUploader } from "../packages/core/src/core/files/google-drive-upload.js";
import { loadConfig } from "../packages/core/src/config.js";
import type { ChatAdapter, ChoiceCardPost } from "../packages/core/src/platforms/chat-adapter.js";
import type { StructuredPanel } from "../packages/core/src/core/types.js";

// Keep the queue's native promise timer on this file's fake clock.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
}));

const channel = { platform: "google-chat", id: "dm.thread", parentId: "dm" };
const panel: StructuredPanel = { color: 0, title: "Working", description: "## Result\n**Ready** [guide](https://example.com)",
  fields: [{ name: "Model", value: "`model-id`" }], footer: "*Running*" };
const choice: ChoiceCardPost = { panel, choiceId: "pick", options: [{ label: "Continue", kind: "prompt" }] };

function setup(driveUploader?: Pick<GoogleDriveUploader, "uploadForSpace">, interval = 0) {
  let sequence = 0;
  const request = vi.fn(async (_scope: string, r: any): Promise<any> => r.url.endsWith("/attachments:upload")
    ? { attachmentDataRef: { attachmentUploadToken: "upload-test" } } : ({
    name: r.method === "PATCH" ? r.url.split("/v1/")[1] : `spaces/dm/messages/app-${++sequence}`,
    thread: r.data?.thread ?? { name: "spaces/dm/threads/thread" },
  }));
  const adapter = new GoogleChatAdapter({ api: { request }, subscription: "projects/test/subscriptions/events",
    allowedUserIds: new Set(["users/42"]), defaultCwd: "/projects", logger: pino({ level: "silent" }),
    writeIntervalMs: interval, driveUploader, ...(driveUploader && { mediaUser: "users/poster", nativeImages: true }) } as any) as ChatAdapter & GoogleChatAdapter;
  return { adapter, request };
}

afterEach(() => vi.useRealTimers());

describe("Google Chat merged surface wiring", () => {
  it("formats outbound text and edits with the formatter's Chat syntax", async () => {
    const { adapter, request } = setup();
    const ref = await adapter.sendMessage(channel, "## Hello\n**Ready** [guide](https://example.com)");
    expect(request.mock.calls[0]![1].data).toMatchObject({ text: "*Hello*\n*Ready* <https://example.com|guide>",
      markupSyntax: "MARKUP_SYNTAX_CHAT", thread: { name: "spaces/dm/threads/thread" } });
    await adapter.editMessage(ref, "~~old~~ **done**");
    expect(request.mock.calls[1]![1].data).toMatchObject({ text: "~old~ *done*", markupSyntax: "MARKUP_SYNTAX_CHAT" });
  });

  it("splits UTF-8 output including thread overhead, without loss and with distinct stable part nonces", async () => {
    const { adapter, request } = setup();
    const text = "🌍".repeat(10_000);
    await adapter.sendMessage(channel, text, { nonce: "large-answer", enforceNonce: true });
    const first = request.mock.calls.map(call => call[1]);
    expect(first.length).toBeGreaterThan(1);
    expect(first.map(r => r.data.text).join("")).toBe(text);
    for (const r of first) {
      expect(Buffer.byteLength(JSON.stringify(r.data))).toBeLessThanOrEqual(32_000);
      expect(r.data.thread.name).toBe("spaces/dm/threads/thread");
    }
    expect(new Set(first.map(r => r.params.messageId)).size).toBe(first.length);
    await adapter.sendMessage(channel, text, { nonce: "large-answer", enforceNonce: true });
    expect(request.mock.calls.slice(first.length).map(call => call[1].params.messageId))
      .toEqual(first.map(r => r.params.messageId));
  });

  it("sends and replaces real status panels as formatted cardsV2", async () => {
    const { adapter, request } = setup();
    const ref = await adapter.sendPanel!(channel, panel, { nonce: "status", enforceNonce: true });
    const post = request.mock.calls[0]![1];
    expect(post.params.messageId).toMatch(/^client-/);
    expect(post.data.thread.name).toBe("spaces/dm/threads/thread");
    expect(post.data.cardsV2[0].card.sections[0].widgets).toEqual([
      { textParagraph: { text: '<b>Result</b><br><b>Ready</b> <a href="https://example.com">guide</a>' } },
      { decoratedText: { topLabel: "Model", text: "<code>model-id</code>", wrapText: true } },
      { textParagraph: { text: "<i>Running</i>" } },
    ]);
    await adapter.editPanel!(ref, { ...panel, title: "Done", description: "**Finished**" });
    expect(request.mock.calls[1]![1]).toMatchObject({ method: "PATCH", url: `https://chat.googleapis.com/v1/${ref.id}`,
      params: { updateMask: "cardsV2" }, data: { cardsV2: [{ card: { header: { title: "Done" } } }] } });
    expect(JSON.stringify(request.mock.calls[1]![1].data)).toContain("<b>Finished</b>");
  });

  it("splits a large edit into a patch and queued continuation messages without losing text", async () => {
    const { adapter, request } = setup();
    const text = "🌍".repeat(10_000);
    await adapter.editMessage({ channel, id: "spaces/dm/messages/original" }, text);
    expect(request.mock.calls[0]![1].method).toBe("PATCH");
    expect(request.mock.calls.slice(1).every(call => call[1].method === "POST")).toBe(true);
    expect(request.mock.calls.length).toBeGreaterThan(1);
    expect(request.mock.calls.map(call => call[1].data.text).join("")).toBe(text);
    expect(request.mock.calls.every(call => Buffer.byteLength(JSON.stringify(call[1].data)) <= 32_000)).toBe(true);
  });

  it("wires layouts, choice closure and sign-in openLink/cancel cards", async () => {
    const { adapter, request } = setup();
    const layout = { blocks: [{ kind: "text" as const, content: "**Details**" }] };
    const layoutRef = await adapter.sendLayout!(channel, layout);
    await adapter.editLayout!(layoutRef, { blocks: [{ kind: "text", content: "**Updated**" }] });
    const choiceRef = await adapter.sendChoiceCard!(channel, choice);
    await adapter.editChoiceCard!(choiceRef, { ...choice, hideButtons: true });
    const signIn = { panel, buttons: [{ label: "Open secure page", style: "link" as const, url: "https://example.com/auth" },
      { label: "Cancel", customId: "elicitation:cancel:auth" }] };
    const authRef = await adapter.sendElicitationCard!(channel, signIn);
    await adapter.editElicitationCard!(authRef, { panel: { ...panel, title: "Cancelled" } });
    const payloads = request.mock.calls.map(call => call[1].data);
    expect(JSON.stringify(payloads[0])).toContain("<b>Details</b>");
    expect(JSON.stringify(payloads[1])).toContain("<b>Updated</b>");
    expect(JSON.stringify(payloads[2])).toContain("seam_choice");
    expect(JSON.stringify(payloads[3])).not.toContain("buttonList");
    expect(JSON.stringify(payloads[4])).toContain('"openLink":{"url":"https://example.com/auth"}');
    expect(JSON.stringify(payloads[4])).toContain("elicitation:cancel:auth");
    expect(JSON.stringify(payloads[5])).toContain("Cancelled");
    expect(request.mock.calls.filter(call => call[1].method === "PATCH").every(call =>
      call[1].params.updateMask === "cardsV2")).toBe(true);
  });

  it("shares the write budget across text, card creates and coalesced card edits", async () => {
    vi.useFakeTimers();
    const { adapter, request } = setup(undefined, 1000);
    const started: number[] = [];
    request.mockImplementation(async (_scope, r) => {
      started.push(Date.now());
      return { name: "spaces/dm/messages/card", thread: r.data?.thread ?? { name: "spaces/dm/threads/thread" } };
    });
    const ref = await adapter.sendMessage(channel, "first");
    const create = adapter.sendPanel!(channel, panel);
    const old = adapter.editPanel!(ref, { ...panel, title: "Old" });
    const latest = adapter.editPanel!(ref, { ...panel, title: "Latest" });
    const sibling = adapter.sendChoiceCard!({ ...channel, id: "dm.sibling" }, choice);
    await vi.advanceTimersByTimeAsync(3000);
    await Promise.all([create, old, latest, sibling]);
    expect(started.map(at => at - started[0]!)).toEqual([0, 1000, 2000, 3000]);
    expect(request.mock.calls[2]![1].data.cardsV2[0].card.header.title).toBe("Latest");
    expect(request.mock.calls.filter(call => call[1].method === "PATCH")).toHaveLength(1);
  });

  it("keeps Discord rich rendering untouched through the multiplexer", async () => {
    const { adapter, request } = setup();
    const dc = { platform: "discord", id: "123" };
    const sendPanel = vi.fn(async () => ({ channel: dc, id: "discord-card" }));
    const discord: ChatAdapter = { platform: "discord", start: async () => {}, stop: async () => {},
      onMessage: () => {}, sendMessage: vi.fn(), editMessage: vi.fn(), sendPanel };
    const mux = multiplexChatAdapters([discord, adapter]);
    await mux.sendPanel!(dc, panel);
    expect(sendPanel).toHaveBeenCalledExactlyOnceWith(dc, panel);
    expect(request).not.toHaveBeenCalled();
    await mux.sendPanel!(channel, panel);
    expect(request.mock.calls[0]![1].data.cardsV2).toHaveLength(1);
    expect(sendPanel).toHaveBeenCalledOnce();
  });

  it("uploads through the merged Shared Drive uploader before posting its link in the original thread", async () => {
    const drive = vi.fn(async (r: any): Promise<any> => r.method === "POST"
      ? { data: undefined, headers: new Headers({ location: "https://upload.example/session" }) }
      : { data: { id: "file1", webViewLink: "https://drive.google.com/file/d/file1/view" }, headers: new Headers() });
    const uploader = new GoogleDriveUploader({ credentialsFile: "/fake/key", folderId: "shared-folder",
      sharing: { kind: "members-only" } }, { request: drive });
    const { adapter, request } = setup(uploader);
    const entries = (email: string) => ({ state: "JOINED", member: { type: "HUMAN", email } });
    request.mockResolvedValueOnce({ memberships: [entries("a@example.org"), entries("A@example.org"),
      { state: "JOINED", member: { type: "BOT" } }], nextPageToken: "page2" });
    request.mockResolvedValueOnce({ memberships: [entries("b@external.example"),
      { ...entries("invited@example.org"), state: "INVITED" }] }).mockResolvedValueOnce({ membershipCount: { joinedDirectHumanUserCount: 2 } });
    const data = Buffer.from("pdf bytes");
    await adapter.sendFile!(channel, { data, filename: "report.pdf", mimeType: "application/pdf", caption: "**Report**" },
      { nonce: "attachment", enforceNonce: true });
    expect(drive.mock.calls[0]![0]).toMatchObject({ data: { parents: ["shared-folder"], name: "report.pdf" } });
    expect(drive.mock.calls[0]![0].url).toContain("supportsAllDrives=true");
    expect(drive.mock.calls[1]![0].data).toBe(data);
    expect(request.mock.calls.slice(0, 2).map(([, r]) => [r.url, r.params.showGroups, r.params.pageToken])).toEqual([
      ["https://chat.googleapis.com/v1/spaces/dm/members", "true", undefined], ["https://chat.googleapis.com/v1/spaces/dm/members", "true", "page2"],
    ]);
    expect(drive.mock.calls.slice(2).map(([r]) => r.data)).toEqual([
      { type: "user", role: "reader", emailAddress: "a@example.org" },
      { type: "user", role: "reader", emailAddress: "b@external.example" },
    ]);
    expect(request.mock.calls[3]![1].data).toMatchObject({ text: "*Report*\n\n<https://drive.google.com/file/d/file1/view|report.pdf>",
      thread: { name: "spaces/dm/threads/thread" } });
    expect(request.mock.calls[3]![1].params.messageId).toMatch(/^client-/);
  });

  it("pins the recipients and the eventual post to the same delivery space during an upload", async () => {
    const first = { platform: "google-chat", id: "first.reply" };
    const resolve = vi.fn().mockReturnValueOnce({ channel: first }).mockReturnValue({ channel: { ...first, id: "other" } });
    const upload = vi.fn(async () => "https://drive.example/file");
    const { adapter, request } = setup({ uploadForSpace: async (_file, _space, readers) => { await readers(); return upload(); } });
    adapter.setCommandDeps({ store: { getByChannel: () => undefined }, deliveryForChannel: resolve } as any);
    request.mockResolvedValueOnce({ memberships: [{ state: "JOINED", member: { type: "HUMAN", email: "first@example.org" } }] }).mockResolvedValueOnce({ membershipCount: { joinedDirectHumanUserCount: 1 } });
    await adapter.sendFile(channel, { data: Buffer.from("data"), filename: "notes.pdf", mimeType: "application/pdf" });
    expect(request.mock.calls.map(([, r]) => r.url)).toEqual([
      "https://chat.googleapis.com/v1/spaces/first/members", "https://chat.googleapis.com/v1/spaces/first", "https://chat.googleapis.com/v1/spaces/first/messages",
    ]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[2]![1].data.thread.name).toBe("spaces/first/threads/reply");
  });

  it.each([
    { state: "JOINED", groupMember: { name: "groups/test" } },
    { state: "JOINED", member: { type: "HUMAN" } },
  ])("requires a space-shared folder when one reader cannot be individually addressed (%j)", async member => {
    const upload = vi.fn(async () => "https://drive.example/file");
    const { adapter, request } = setup({ uploadForSpace: async (_file, _space, readers) => { await readers(); return upload(); } });
    request.mockResolvedValueOnce({ memberships: [
      { state: "JOINED", member: { type: "HUMAN", email: "viewer@example.org" } }, member,
    ] });
    await expect(adapter.sendFile(channel, { data: Buffer.from("data"), filename: "notes.pdf", mimeType: "application/pdf" }))
      .rejects.toThrow("GOOGLE_CHAT_DRIVE_SPACE_FOLDERS");
    expect(upload).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([, r]) => r.method === "POST")).toBe(false);
  });

  it.each([{ joinedDirectHumanUserCount: 2 }, { joinedDirectHumanUserCount: 1, joinedGroupCount: 1 }])(
    "withholds the link when Google's membership count includes undisclosed participants %j", async membershipCount => {
      const { adapter, request } = setup({ uploadForSpace: async (_file, _space, readers) => { await readers(); return "unused"; } });
      request.mockResolvedValueOnce({ memberships: [{ state: "JOINED", member: { type: "HUMAN", email: "visible@example.org" } }] })
        .mockResolvedValueOnce({ membershipCount });
      await expect(adapter.sendFile(channel, { data: Buffer.from("data"), filename: "file.txt", mimeType: "text/plain" }))
        .rejects.toThrow("full membership");
      expect(request.mock.calls.every(([, r]) => r.method === "GET")).toBe(true);
    });

  it("preserves the hidden-roster cause and withholds delivery, even for images", async () => {
    const upload = vi.fn(async () => "https://drive.example/file");
    const { adapter, request } = setup({ uploadForSpace: async (_file, _space, readers) => { await readers(); return upload(); } });
    const cause = Object.assign(new Error("Insufficient scope"), { response: { status: 403 } });
    request.mockRejectedValueOnce(cause);
    await expect(adapter.sendFile(channel, { data: Buffer.from("data"), filename: "image.png", mimeType: "image/png" }))
      .rejects.toMatchObject({ cause, message: expect.stringContaining("Insufficient scope") });
    expect(upload).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([, r]) => r.method === "POST")).toBe(false);
  });

  it("resolves a hidden bot DM only against the same joined Google user in a mutual space", async () => {
    const grant = vi.fn();
    const { adapter, request } = setup({ uploadForSpace: async (_file, _space, readers) => { grant(await readers()); return "https://drive.example/dm"; } });
    request.mockRejectedValueOnce(Object.assign(new Error("Not a member"), { response: { status: 403 } }))
      .mockResolvedValueOnce({ spaceType: "DIRECT_MESSAGE", membershipCount: { joinedDirectHumanUserCount: 1 } })
      .mockResolvedValueOnce({ memberships: [{ state: "JOINED", member: { type: "HUMAN", name: "users/42" } }] })
      .mockResolvedValueOnce({ spaces: [{ name: "spaces/first" }], nextPageToken: "next" })
      .mockResolvedValueOnce({ state: "JOINED", member: { name: "users/55", type: "HUMAN", email: "wrong@example.org" } })
      .mockResolvedValueOnce({ spaces: [{ name: "spaces/mutual" }] })
      .mockResolvedValueOnce({ state: "JOINED", member: { name: "users/42", type: "HUMAN", email: "right@example.org" } });
    await adapter.sendFile(channel, { data: Buffer.from("data"), filename: "file.txt", mimeType: "text/plain" });
    expect(grant).toHaveBeenCalledWith(["right@example.org"]);
    expect(request.mock.calls[4]![1].url).toContain("/spaces/first/members/42");
    expect(request.mock.calls[5]![1].params.pageToken).toBe("next");
    expect(request.mock.calls[6]![1].url).toContain("/spaces/mutual/members/42");
  });

  it("uploads an image original to the bound Space folder and posts its link when the media user has not joined", async () => {
    const folder = "space-folder", root = "drive-root";
    const drive = vi.fn(async (r: any): Promise<any> => {
      if (r.url.endsWith("/" + folder)) return { data: { parents: [root], mimeType: "application/vnd.google-apps.folder" } };
      if (r.url.endsWith("/permissions/space-viewer")) return { data: { type: "group", permissionDetails: [{ inheritedFrom: folder }] } };
      if (r.method === "POST") return { headers: new Headers({ location: "https://upload.example/session" }) };
      return { data: { id: "image-file", webViewLink: "https://drive.example/image-file" } };
    });
    const { adapter, request } = setup(new GoogleDriveUploader({ credentialsFile: "/fake", folderId: root,
      sharing: { kind: "members-only" }, spaceFolders: { "spaces/dm": { folderId: folder, permissionId: "space-viewer" } } }, { request: drive }));
    request.mockResolvedValueOnce({ spaceType: "SPACE" }).mockResolvedValueOnce({ state: "INVITED" });
    const bytes = Buffer.from([0, 1, 2]);
    await adapter.sendFile(channel, { data: bytes, filename: "photo.png", mimeType: "application/octet-stream" });
    expect(drive.mock.calls[1]![0].data).toEqual({ parents: [folder], name: "photo.png", mimeType: "image/png" });
    expect(drive.mock.calls[2]![0].data).toBe(bytes);
    expect(drive.mock.calls[3]![0].url).toContain("/files/image-file/permissions/space-viewer");
    expect(request.mock.calls.filter(([, r]) => r.method === "POST").map(([scope, r]) => [scope, r.data.text]))
      .toEqual([["chat", "<https://drive.example/image-file|photo.png>"]]);
  });

  it("preserves the real upload failure without posting a pretend upload or changing settings", async () => {
    const cause = Object.assign(new Error("Drive folder access denied"), { response: { status: 403 } });
    const upload = vi.fn(async () => { throw cause; });
    const { adapter, request } = setup({ uploadForSpace: async (_file, _space, readers) => { await readers(); return upload(); } });
    request.mockResolvedValueOnce({ memberships: [{ state: "JOINED", member: { type: "HUMAN", email: "reader@example.org" } }] }).mockResolvedValueOnce({ membershipCount: { joinedDirectHumanUserCount: 1 } });
    await expect(adapter.sendFile!(channel, { data: Buffer.from("body"), filename: "note.txt", mimeType: "text/plain" }))
      .rejects.toBe(cause);
    expect(upload).toHaveBeenCalledOnce();
    expect(request.mock.calls.some(([, r]) => r.method === "POST")).toBe(false);
  });

  it("posts real text and binary attachments when Drive is not configured", async () => {
    const { adapter, request } = setup();
    await adapter.sendFile!(channel, { data: Buffer.from("hello"), filename: "note.txt", mimeType: "text/plain" });
    await adapter.sendFile!(channel, { data: Buffer.from([1, 2]), filename: "file.pdf", mimeType: "application/pdf" });
    const uploads = request.mock.calls.filter(([, r]) => r.url.includes("/attachments:upload"));
    expect(uploads).toHaveLength(2);
    expect(uploads[0]![1].data.includes(Buffer.from("hello"))).toBe(true);
    expect(uploads[1]![1].data.includes(Buffer.from([1, 2]))).toBe(true);
    expect(request.mock.calls.every(call => call[1].url.startsWith("https://chat.googleapis.com/"))).toBe(true);
  });

  it("loads the existing uploader's destination and policy explicitly without ambient settings", () => {
    const config = loadConfig({ env: { DISCORD_BOT_TOKEN: "fake", DISCORD_ALLOWED_USER_IDS: "42", REPOS_ROOT: tmpdir(),
      GOOGLE_CHAT_DRIVE_FOLDER_ID: "shared-folder", GOOGLE_CHAT_DRIVE_SHARING_POLICY: "domain-readable",
      GOOGLE_CHAT_DRIVE_DOMAIN: "example.com" } }) as any;
    expect(config.GOOGLE_CHAT_DRIVE_FOLDER_ID).toBe("shared-folder");
    expect(config.GOOGLE_CHAT_DRIVE_SHARING_POLICY).toBe("domain-readable");
    expect(config.GOOGLE_CHAT_DRIVE_DOMAIN).toBe("example.com");
  });
});
