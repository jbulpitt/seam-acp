# GIFs in agent replies

Use `gif_pick` for one GIF or `gif_search` to compare a short list. Both read
the configured status-card library. Neither posts a message or changes card
settings. A reply GIF stays in the conversation after the turn finishes, even
with status-card GIFs off.

## Choose a GIF

- `gif_pick({})` picks a random GIF from the whole library.
- `gif_pick({emotion: "excited"})` picks randomly from one mood.
- `gif_pick({query: "Michael Scott shrug"})` returns the best match.
- `gif_pick({query: "cat", emotion: "confused", random: true})` picks a random
  confused cat. Use `visualOnly: true` for clips with sampled-frame tags.
- `gif_search({query: "high five", limit: 3})` returns a total and up to three
  candidates. It defaults to four results and accepts one to ten. Each includes
  a string ID, title, emotions, sample tags and a visual review flag.
- `gif_pick({id: "1002723424595766"})` reuses a selection. Keep IDs as strings.
  To avoid repeats, supply `excludeIds` with previous IDs on a new search or pick.

Put the returned `reply` block at the very end of the response, after all the
text. The GIF posts where the block is, in Discord and Google Chat, so a block
near the top splits the message.
You can also use an ID directly from search.

````markdown
I had the same question.

```seam-gif
1002723424595766
```
````

Matching uses whole words, common aliases, and phrases. Try actions like
applause, celebration, greeting, waiting, or facepalm. If no GIF matches,
simplify the query or leave it out of the reply. A removed ID never substitutes
a different GIF. The renderer uses an image embed or a link if embedding fails.
The chat client controls playback.

## Library and enrichment

The manifest determines which clips are available. The standard library joins
each URL to its title and original query, when available, in `state/index.json`.
The first search loads the index. Searches share it until the manifest changes
or Seam restarts. Unfiltered random picks and exact IDs use the manifest alone.
Custom manifest URLs use filenames as titles.

The plugin derives topics and moods locally. `gif-visual.json` supplements the
default library with subject and action tags from sampled frames. Its mood
labels take precedence over title guesses. A visual review samples the start,
middle and end, so it can miss a brief transition or text. Clips without
evidence for an emotion remain searchable by subject.

To export a snapshot, run `node --import tsx scripts/export-reply-gifs.ts > reply-gifs.json`
from the checkout. The export uses the same enrichment code and contains
metadata only. There are no image model calls at reply time.
