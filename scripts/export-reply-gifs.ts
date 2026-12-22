/** Export the same searchable metadata the reply tools use. No GIF downloads or bucket writes. */
import { pino } from "pino";
import { CardGifCatalog, DEFAULT_GIF_MANIFEST_URL } from "../packages/core/src/plugins/card-visuals/card-gifs.js";
import { ReplyGifLibrary } from "../packages/core/src/plugins/card-visuals/gif-library.js";

const url = process.env.SIMPLE_CARD_GIF_MANIFEST_URL || DEFAULT_GIF_MANIFEST_URL;
const catalog = new CardGifCatalog({ url, logger: pino({}, process.stderr) });
await catalog.refresh();
const entries = await new ReplyGifLibrary(catalog).search({});
console.log(JSON.stringify({ version: 1, entries }, null, 2));
