import { execFile } from "node:child_process";
import { z } from "zod";
import { invalidArgumentError } from "../../lib/invalid-argument.js";
import type { Plugin } from "../types.js";

const projectPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const notificationArgs = z.object({
  message: z.string().refine(message => {
    const bytes = Buffer.byteLength(message);
    return bytes > 0 && bytes <= 4096;
  }, "Message must contain 1 to 4096 UTF-8 bytes"),
  title: z.string().optional(),
  priority: z.number().int().min(1).max(5).optional(),
  dedupeKey: z.string().optional(),
  project: z.string().regex(projectPattern, "Project must be lowercase kebab case").optional(),
  mirrorToPhone: z.boolean().optional(),
});
type Notification = z.infer<typeof notificationArgs>;

function publish(topic: string, notification: Notification): Promise<string> {
  const args = ["--topic", topic];
  if (notification.title !== undefined) args.push(`--title=${notification.title}`);
  if (notification.priority !== undefined) args.push(`--priority=${notification.priority}`);
  if (notification.dedupeKey !== undefined) args.push(`--dedupe-key=${notification.dedupeKey}`);

  return new Promise((resolve, reject) => {
    let inputError: Error | undefined;
    const child = execFile("notify", args, (error, stdout, stderr) => {
      if (error) {
        reject(stderr.trim() ? new Error(stderr.trim()) : error);
        return;
      }
      if (inputError) {
        reject(inputError);
        return;
      }
      resolve(stdout.trim());
    });
    child.stdin?.on("error", error => { inputError = error; }).end(notification.message);
  });
}

export function createNtfyPlugin(topicPrefix: string): Plugin {
  const phoneTopic = `${topicPrefix}-alerts`;
  const projectTopicPrefix = `${topicPrefix}-project-`;
  return {
    id: "ntfy", apiVersion: 1, builtin: true,
    contributions: {
      mcp: [{
        descriptor: {
          name: "notify_phone",
          description: `Send an ntfy alert. Omit project to publish to ${phoneTopic}. Pass a project slug to publish to ${projectTopicPrefix}<project>, which can be created on the first send. Set mirrorToPhone to also copy that alert to ${phoneTopic}. The result reports acceptance by ntfy per destination.`,
          inputSchema: {
            type: "object",
            properties: {
              message: { type: "string", description: "Notification text, 1 to 4096 UTF-8 bytes." },
              title: { type: "string" },
              priority: { type: "integer", minimum: 1, maximum: 5 },
              dedupeKey: { type: "string", description: "Optional stable event key for suppressing duplicates per topic." },
              project: { type: "string", pattern: projectPattern.source, maxLength: 64 - projectTopicPrefix.length },
              mirrorToPhone: { type: "boolean", description: "Also send a project alert to the shared phone topic. Defaults to false." },
            },
            required: ["message"],
          },
        },
        access: "mutating",
        authorization: "user",
        available: () => true,
        instruction: "- notify_phone(message, title?, priority?, dedupeKey?, project?, mirrorToPhone?): publish an ntfy alert. Use the project slug for a project feed. Omit it for a direct phone alert, or set mirrorToPhone when the user wants both. Keep lock-screen notification text generic.",
        handle: async ({ args }) => {
          const parsed = notificationArgs.safeParse(args);
          if (!parsed.success) throw invalidArgumentError(parsed.error);
          const notification = parsed.data;
          const topic = notification.project ? projectTopicPrefix + notification.project : phoneTopic;
          if (topic.length > 64) throw invalidArgumentError(new RangeError("The resulting ntfy topic exceeds 64 characters"));
          const topics = [topic];
          if (notification.project && notification.mirrorToPhone) topics.push(phoneTopic);

          const deliveries: Array<{ topic: string; messageId?: string; error?: string }> = [];
          for (const destination of topics) {
            try {
              deliveries.push({ topic: destination, messageId: await publish(destination, notification) });
            } catch (error) {
              deliveries.push({ topic: destination, error: error instanceof Error ? error.message : String(error) });
            }
          }
          const text = deliveries.map(delivery => delivery.error
            ? `${delivery.topic}: ${delivery.error}`
            : `ntfy accepted ${delivery.messageId} on ${delivery.topic}.`).join("\n");
          return {
            content: [{ type: "text", text }],
            structuredContent: { deliveries },
            isError: deliveries.some(delivery => delivery.error !== undefined),
          };
        },
      }],
    },
  };
}
