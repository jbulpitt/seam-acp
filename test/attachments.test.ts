import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeHostAttachment } from "../packages/bridge/src/host-files.js";
import {
  mapAttachmentsToBlocks,
  isInlineableForAgent,
  resolveModelVisionRouting,
  MAX_ATTACHMENTS,
  MAX_BYTES_PER_ATTACHMENT,
  MAX_INLINE_TEXT_BYTES,
} from "../packages/core/src/agents/attachments.js";
import type { MessageAttachment } from "../packages/core/src/platforms/chat-adapter.js";
import { Orchestrator } from "../packages/core/src/platforms/discord/orchestrator.js";

function fakeFetch(map: Record<string, { body: string | Uint8Array; ok?: boolean }>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    const entry = map[url];
    if (!entry) throw new Error(`unexpected url: ${url}`);
    const body = entry.body;
    return {
      ok: entry.ok ?? true,
      status: 200,
      statusText: "OK",
      arrayBuffer: async () =>
        typeof body === "string"
          ? new TextEncoder().encode(body).buffer
          : body.buffer,
    } as unknown as Response;
  }) as typeof fetch;
}

const a = (over: Partial<MessageAttachment> = {}): MessageAttachment => ({
  url: "https://cdn.example/file.bin",
  filename: "file.bin",
  contentType: "application/octet-stream",
  size: 100,
  ...over,
});

describe("isInlineableForAgent", () => {
  it("stages standard images for a no-vision agent (image:false)", () => {
    // The bug: a JPEG to Grok (advertises image:false) was classed inlineable,
    // so it was never staged — and mapAttachmentsToBlocks then degraded it to a
    // bytes-less attachment:// link. It must be treated as non-inlineable so the
    // caller stages it to a readable path instead.
    expect(isInlineableForAgent("image/jpeg", "IMG_1181.jpg", false)).toBe(false);
    expect(isInlineableForAgent("image/png", "shot.png", false)).toBe(false);
  });

  it("keeps images inline for a vision agent, or when capability is unknown", () => {
    expect(isInlineableForAgent("image/jpeg", "IMG_1181.jpg", true)).toBe(true);
    expect(isInlineableForAgent("image/jpeg", "IMG_1181.jpg", undefined)).toBe(true);
  });

  it("keeps small text inline with embeddedContext regardless of vision", () => {
    const text = { size: 10, embeddedContext: true };
    expect(isInlineableForAgent("text/plain", "notes.txt", false, text)).toBe(true);
    expect(isInlineableForAgent("application/json", "data.json", false, text)).toBe(true);
  });

  it("leaves non-inlineable binaries (PDF/HEIC) non-inlineable — always staged", () => {
    expect(isInlineableForAgent("application/pdf", "doc.pdf", true)).toBe(false);
    expect(isInlineableForAgent("image/heic", "page.heic", true)).toBe(false);
    expect(isInlineableForAgent("image/heic", "page.heic", false)).toBe(false);
  });
});

describe("resolveModelVisionRouting", () => {
  it("forces tool-mediated and no-vision models onto the staging path", () => {
    expect(resolveModelVisionRouting(true, "tool")).toEqual({
      agentHasVision: false,
      viaTool: true,
    });
    expect(resolveModelVisionRouting(undefined, "tool")).toEqual({
      agentHasVision: false,
      viaTool: true,
    });
    expect(resolveModelVisionRouting(true, "none")).toEqual({
      agentHasVision: false,
      viaTool: false,
    });
  });

  it("keeps native models constrained by the ACP transport capability", () => {
    expect(resolveModelVisionRouting(true, "native")).toEqual({
      agentHasVision: true,
      viaTool: false,
    });
    expect(resolveModelVisionRouting(false, "native")).toEqual({
      agentHasVision: false,
      viaTool: false,
    });
    expect(resolveModelVisionRouting(undefined, "native")).toEqual({
      agentHasVision: false,
      viaTool: false,
    });
  });

  it("preserves advertised ACP routing and stages images when transport capability is unknown", () => {
    expect(resolveModelVisionRouting(true, undefined)).toEqual({
      agentHasVision: true,
      viaTool: false,
    });
    expect(resolveModelVisionRouting(undefined, undefined)).toEqual({
      agentHasVision: false,
      viaTool: false,
    });
  });
});

describe("remote attachment staging", () => {
  it("keeps inline images and writes non-inline files to the agent host", async () => {
    const image = a({
      url: "https://cdn.example/cat.png",
      filename: "cat.png",
      contentType: "image/png",
      size: 3,
    });
    const pdf = a({
      url: "https://cdn.example/report.pdf",
      filename: "report.pdf",
      contentType: "application/pdf",
      size: 8,
    });
    const hostWriter = vi.fn(async (filename: string) => `/remote/.seam-attachments/${filename}`);
    const priorFetch = globalThis.fetch;
    globalThis.fetch = fakeFetch({ [pdf.url]: { body: "pdf body" } });
    try {
      const result = await (Orchestrator.prototype as any).partitionAndStageAttachments.call(
        { logger: { warn: vi.fn() } },
        [image, pdf],
        true,
        false,
        "discord:thread-1",
        hostWriter
      );
      expect(result.inline).toEqual([image]);
      expect(hostWriter).toHaveBeenCalledOnce();
      expect(hostWriter.mock.calls[0]![0]).toMatch(/-report\.pdf$/);
      expect(Buffer.from(hostWriter.mock.calls[0]![1] as Buffer).toString("utf8")).toBe("pdf body");
      expect(result.hint).toContain("/remote/.seam-attachments/");
      expect(result.hint).toContain("saved on the agent host");
      expect(result.hint).not.toContain("auto-cleaned after ~48h");
    } finally {
      globalThis.fetch = priorFetch;
    }
  });

  it("stages a 6 MiB image for a model with tool vision", async () => {
    const bytes = Buffer.alloc(6 * 1024 * 1024, 0x7a);
    const image = a({
      url: "https://cdn.example/photo.png",
      filename: "photo.png",
      contentType: "image/png",
      size: bytes.length,
    });
    const routing = resolveModelVisionRouting(true, "tool");
    const stagedPath = "/remote/.seam-attachments/photo.png";
    const hostWriter = vi.fn(async (_filename: string, _content: Buffer) => stagedPath);
    const download = vi.spyOn(globalThis, "fetch").mockImplementation(fakeFetch({ [image.url]: { body: bytes } }));
    try {
      const result = await (Orchestrator.prototype as any).partitionAndStageAttachments.call(
        { logger: { warn: vi.fn() } },
        [image],
        routing.agentHasVision,
        routing.viaTool,
        "discord:thread-1",
        hostWriter
      );
      expect(result.hint).toContain(stagedPath);
      expect(result.inline).toEqual([]);
      expect(hostWriter).toHaveBeenCalledOnce();
      expect(hostWriter.mock.calls[0]![1].equals(bytes)).toBe(true);
    } finally {
      download.mockRestore();
    }
  });
});

describe("text attachment delivery", () => {
  function textAttachment(size: number) {
    const tail = `OWN-ATTACHMENT-TAIL-${randomUUID()}`;
    const bytes = Buffer.alloc(size, "x");
    bytes.write(tail, size - Buffer.byteLength(tail));
    const attachment = a({
      url: `data:text/plain;base64,${bytes.toString("base64")}`,
      filename: "notes.txt",
      contentType: "text/plain",
      size: bytes.length,
    });
    return { attachment, bytes, tail };
  }

  it.each([
    { label: "262145-byte text", size: MAX_INLINE_TEXT_BYTES + 1, embeddedContext: true },
    { label: "disabled embeddedContext", size: 128, embeddedContext: false },
    { label: "missing embeddedContext", size: 128, embeddedContext: undefined },
  ])("stages $label through the host writer before mapping", async ({ size, embeddedContext }) => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "seam-attachment-delivery-"));
    const { attachment, bytes, tail } = textAttachment(size);
    let stagedPath = "";
    const hostWriter = vi.fn(async (filename: string, content: Buffer) => {
      const result = await writeHostAttachment({
        requestedCwd: cwd,
        fallbackCwd: cwd,
        filename,
        base64: content.toString("base64"),
      });
      stagedPath = result.path;
      return stagedPath;
    });
    try {
      const result = await (Orchestrator.prototype as any).partitionAndStageAttachments.call(
        { logger: { warn: vi.fn() } },
        [attachment], true, false, "discord:owned-attachment-test", hostWriter, embeddedContext
      );
      const mapped = await mapAttachmentsToBlocks(result.inline, {
        capabilities: { image: true, embeddedContext },
      });
      expect(hostWriter).toHaveBeenCalledOnce();
      expect(hostWriter.mock.calls[0]![1].equals(bytes)).toBe(true);
      expect((await fs.readFile(stagedPath)).equals(bytes)).toBe(true);
      expect(path.dirname(stagedPath)).toBe(path.join(cwd, ".seam-attachments"));
      expect(result.hint).toContain(`\`${stagedPath}\``);
      expect(result.hint).toContain("saved on the agent host");
      expect(result.hint).not.toContain("attachment://");
      expect(result.hint).not.toContain(tail);
      expect(attachment.filename).not.toContain(tail);
      expect(result.inline).toEqual([]);
      expect(mapped).toEqual({ blocks: [], rejected: [] });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("embeds exactly 256 KiB of text without a host write", async () => {
    const { attachment, bytes } = textAttachment(MAX_INLINE_TEXT_BYTES);
    const hostWriter = vi.fn(async () => "/unused-host-path");
    const result = await (Orchestrator.prototype as any).partitionAndStageAttachments.call(
      { logger: { warn: vi.fn() } },
      [attachment], true, false, "discord:owned-attachment-test", hostWriter, true
    );
    const mapped = await mapAttachmentsToBlocks(result.inline, {
      capabilities: { image: true, embeddedContext: true },
    });
    expect(hostWriter).not.toHaveBeenCalled();
    expect(result.hint).toBeNull();
    expect(mapped.rejected).toEqual([]);
    expect(mapped.blocks).toHaveLength(1);
    expect(mapped.blocks[0]).toMatchObject({
      type: "resource",
      resource: { uri: "attachment://notes.txt", mimeType: "text/plain" },
    });
    const resource = (mapped.blocks[0] as { resource: { text: string } }).resource;
    expect(Buffer.from(resource.text, "utf8").equals(bytes)).toBe(true);
  });

  it("stages text above 5 MiB with its real bytes and host path", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "seam-large-text-delivery-"));
    const { attachment, bytes, tail } = textAttachment(MAX_BYTES_PER_ATTACHMENT + 1);
    const download = vi.spyOn(globalThis, "fetch").mockImplementation(fakeFetch({ [attachment.url]: { body: bytes } }));
    let stagedPath = "";
    const hostWriter = vi.fn(async (filename: string, content: Buffer) => {
      const written = await writeHostAttachment({ requestedCwd: cwd, fallbackCwd: cwd,
        filename, base64: content.toString("base64") });
      stagedPath = written.path;
      return stagedPath;
    });
    try {
      const result = await (Orchestrator.prototype as any).partitionAndStageAttachments.call(
        { logger: { warn: vi.fn() } },
        [attachment], true, false, "discord:owned-attachment-test", hostWriter, true
      );
      expect(hostWriter).toHaveBeenCalledOnce();
      expect(Buffer.compare(hostWriter.mock.calls[0]![1], bytes)).toBe(0);
      expect(Buffer.compare(await fs.readFile(stagedPath), bytes)).toBe(0);
      expect(path.dirname(stagedPath)).toBe(path.join(cwd, ".seam-attachments"));
      expect(result.hint).toContain(`\`${stagedPath}\``);
      expect(result.hint).not.toContain("attachment://");
      expect(result.hint).not.toContain(tail);
      expect(result.inline).toEqual([]);
      expect(await mapAttachmentsToBlocks(result.inline, { capabilities: { embeddedContext: true } }))
        .toEqual({ blocks: [], rejected: [] });
    } finally {
      download.mockRestore();
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("mapAttachmentsToBlocks", () => {
  it("returns empty for empty input", async () => {
    const r = await mapAttachmentsToBlocks([], {});
    expect(r.blocks).toEqual([]);
    expect(r.rejected).toEqual([]);
  });

  it("inlines images as image blocks when capability present", async () => {
    const url = "https://cdn.example/cat.png";
    const bytes = new Uint8Array([1, 2, 3]);
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "cat.png", contentType: "image/png", size: 3 })],
      { capabilities: { image: true }, fetchFn: fakeFetch({ [url]: { body: bytes } }) }
    );
    expect(r.rejected).toEqual([]);
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: Buffer.from(bytes).toString("base64"),
    });
  });

  it("falls back to resource_link for images when capability missing", async () => {
    const url = "https://cdn.example/cat.png";
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "cat.png", contentType: "image/png", size: 3 })],
      { capabilities: {} }
    );
    expect(r.blocks[0]).toMatchObject({ type: "resource_link", uri: "attachment://cat.png", name: "cat.png" });
    expect(r.rejected).toHaveLength(0);
  });

  it("falls back to resource_link for HEIC even when image capability present", async () => {
    const r = await mapAttachmentsToBlocks(
      [a({ filename: "photo.heic", contentType: "image/heic", size: 3 })],
      { capabilities: { image: true } }
    );
    expect(r.blocks[0]).toMatchObject({ type: "resource_link", uri: "attachment://photo.heic", name: "photo.heic" });
    expect(r.rejected).toHaveLength(0);
  });

  it("rejects audio when capability missing", async () => {
    const r = await mapAttachmentsToBlocks(
      [a({ filename: "voice.ogg", contentType: "audio/ogg", size: 100 })],
      { capabilities: { image: true, embeddedContext: true } }
    );
    expect(r.blocks).toHaveLength(0);
    expect(r.rejected).toEqual([
      { filename: "voice.ogg", reason: expect.stringContaining("audio") },
    ]);
  });

  it("inlines audio when capability present", async () => {
    const url = "https://cdn.example/voice.ogg";
    const bytes = new Uint8Array([9, 8, 7]);
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "voice.ogg", contentType: "audio/ogg", size: 3 })],
      { capabilities: { audio: true }, fetchFn: fakeFetch({ [url]: { body: bytes } }) }
    );
    expect(r.blocks[0]).toMatchObject({ type: "audio", mimeType: "audio/ogg" });
  });

  it("inlines text-ish files as embedded resources when capability present", async () => {
    const url = "https://cdn.example/notes.md";
    const text = "# hello\nworld";
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "notes.md", contentType: "text/markdown", size: text.length })],
      { capabilities: { embeddedContext: true }, fetchFn: fakeFetch({ [url]: { body: text } }) }
    );
    expect(r.blocks[0]).toMatchObject({
      type: "resource",
      resource: { uri: "attachment://notes.md", mimeType: "text/markdown", text },
    });
  });

  it("detects text by extension when MIME is generic", async () => {
    const url = "https://cdn.example/script.ts";
    const text = "export const x = 1;";
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "script.ts", contentType: "application/octet-stream", size: text.length })],
      { capabilities: { embeddedContext: true }, fetchFn: fakeFetch({ [url]: { body: text } }) }
    );
    expect(r.blocks[0]).toMatchObject({ type: "resource" });
  });

  it("falls back to resource_link for text files when over inline-size limit", async () => {
    const url = "https://cdn.example/big.txt";
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "big.txt", contentType: "text/plain", size: MAX_INLINE_TEXT_BYTES + 1 })],
      { capabilities: { embeddedContext: true } }
    );
    expect(r.blocks[0]).toMatchObject({ type: "resource_link", uri: "attachment://big.txt" });
    expect(r.rejected).toHaveLength(0);
  });

  it("falls back to resource_link for text files when capability missing", async () => {
    const url = "https://cdn.example/notes.md";
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "notes.md", contentType: "text/markdown", size: 10 })],
      { capabilities: {} }
    );
    expect(r.blocks[0]).toMatchObject({ type: "resource_link", uri: "attachment://notes.md", name: "notes.md" });
    expect(r.rejected).toHaveLength(0);
  });

  it("inlines unknown binary as blob when embeddedContext present", async () => {
    const url = "https://cdn.example/report.docx";
    const bytes = new Uint8Array([1, 2, 3]);
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "report.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 3 })],
      { capabilities: { embeddedContext: true }, fetchFn: fakeFetch({ [url]: { body: bytes } }) }
    );
    expect(r.blocks[0]).toMatchObject({ type: "resource" });
    expect(r.rejected).toHaveLength(0);
  });

  it("falls back to resource_link for unknown binary when no embeddedContext", async () => {
    const url = "https://cdn.example/report.docx";
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "report.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 100 })],
      { capabilities: {} }
    );
    expect(r.blocks[0]).toMatchObject({ type: "resource_link", uri: "attachment://report.docx" });
    expect(r.rejected).toHaveLength(0);
  });

  it("rejects attachments larger than the per-file byte limit", async () => {
    const r = await mapAttachmentsToBlocks(
      [a({ filename: "huge.png", contentType: "image/png", size: MAX_BYTES_PER_ATTACHMENT + 1 })],
      { capabilities: { image: true } }
    );
    expect(r.blocks).toHaveLength(0);
    expect(r.rejected[0]).toMatchObject({ filename: "huge.png" });
    expect(r.rejected[0].reason).toMatch(/larger/i);
  });

  it("rejects attachments past the count limit", async () => {
    const list = Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, i) =>
      a({ filename: `f${i}.dat`, contentType: "application/x-thing", size: 10 })
    );
    const r = await mapAttachmentsToBlocks(list, { capabilities: {} });
    // With no embeddedContext, binary files become resource_links (not rejected).
    expect(r.blocks).toHaveLength(MAX_ATTACHMENTS);
    expect(r.rejected).toHaveLength(2);
    expect(r.rejected[0].reason).toMatch(/limit/i);
  });

  it("falls back to resource_link if download fails", async () => {
    const url = "https://cdn.example/cat.png";
    const failing: typeof fetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const r = await mapAttachmentsToBlocks(
      [a({ url, filename: "cat.png", contentType: "image/png", size: 3 })],
      { capabilities: { image: true }, fetchFn: failing }
    );
    expect(r.blocks[0]).toMatchObject({ type: "resource_link", uri: "attachment://cat.png" });
  });
});
