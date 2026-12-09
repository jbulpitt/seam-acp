import { DOMParser, type Element, type Node } from "@xmldom/xmldom";

export type SpeechInput = { text: string; ssml?: never } | { ssml: string; text?: never };
export type SpeechSegment = { text: string } | { silenceMs: number };

/** The supported SSML subset is resolved before any provider request. */
export function speechSegments(input: SpeechInput): SpeechSegment[] {
  if ((typeof input.text === "string") === (typeof input.ssml === "string")) {
    throw new Error("Provide exactly one nonempty string: text or ssml.");
  }
  if (typeof input.text === "string") {
    if (!input.text.trim()) throw new Error("text must contain nonempty speech.");
    return [{ text: input.text }];
  }
  if (!input.ssml?.trim()) throw new Error("ssml must contain nonempty speech.");
  const doc = new DOMParser({ onError: (_level, message) => { throw new Error(`Malformed SSML XML: ${message}`); } })
    .parseFromString(input.ssml, "application/xml");
  if (doc.doctype) throw new Error("Unsupported SSML document type; use a speak root with text, sub and break.");
  const root = doc.documentElement;
  if (root?.tagName !== "speak") throw new Error("SSML requires a <speak> root.");
  attributes(root, ["version", "xmlns"]);
  if (root.hasAttribute("version") && !["1.0", "1.1"].includes(root.getAttribute("version") ?? "")) {
    throw new Error("Unsupported speak version; use 1.0 or 1.1.");
  }
  if (root.hasAttribute("xmlns") && root.getAttribute("xmlns") !== "http://www.w3.org/2001/10/synthesis") {
    throw new Error("Unsupported speak xmlns; use the W3C speech-synthesis namespace.");
  }
  const parts: SpeechSegment[] = [];
  let pending = "";
  const flush = () => { if (pending.trim()) parts.push({ text: pending.trim() }); pending = ""; };
  const text = (node: Node): string => {
    if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue ?? "";
    if (node.nodeType === 8) return "";
    throw new Error("Unsupported content inside sub; use plain text with an alias.");
  };
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === 3 || node.nodeType === 4 || node.nodeType === 8) { pending += text(node); continue; }
    if (node.nodeType !== 1) throw new Error("Unsupported SSML node; use text, sub and break.");
    const element = node as Element;
    if (element.tagName === "sub") {
      attributes(element, ["alias"]);
      const alias = element.getAttribute("alias");
      if (!alias?.trim()) throw new Error("SSML sub requires a nonempty alias attribute.");
      for (const child of Array.from(element.childNodes)) text(child);
      pending += alias;
    } else if (element.tagName === "break") {
      attributes(element, ["time"]);
      if (element.childNodes.length) throw new Error("SSML break must be empty.");
      const duration = element.getAttribute("time") ?? "";
      if (!/^(?:\d+(?:\.\d+)?|\.\d+)(ms|s)$/.test(duration)) throw new Error(`Invalid SSML break time ${JSON.stringify(duration)}; use nonnegative milliseconds or seconds, such as 500ms or 0.5s.`);
      const milliseconds = Number.parseFloat(duration) * (duration.endsWith("ms") ? 1 : 1000);
      if (!Number.isFinite(milliseconds)) throw new Error("Invalid SSML break time: duration must be finite.");
      flush(); parts.push({ silenceMs: milliseconds });
    } else throw new Error(`Unsupported SSML element <${element.tagName}>; supported elements are speak, sub and break.`);
  }
  flush();
  if (!parts.some(part => "text" in part)) throw new Error("SSML contains empty speech.");
  return parts;
}

function attributes(element: Element, allowed: string[]): void {
  for (const attribute of Array.from(element.attributes)) {
    if (!allowed.includes(attribute.name)) throw new Error(`Unsupported attribute ${attribute.name} on SSML ${element.tagName}.`);
  }
}
