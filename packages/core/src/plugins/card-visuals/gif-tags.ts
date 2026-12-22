/** Concepts used both for indexing titles and interpreting searches. */
const moods: Record<string, string> = {
  happy: "happiness|joy|joyful|cheerful|delighted|smile|smiles|smiling|grin|grinning|bliss|yay",
  excited: "excitement|exciting|ecstatic|hyped|hype|thrilled|woohoo|yippee|hooray|celebrating|cheering",
  amused: "amusement|laugh|laughs|laughing|laughter|lol|lmao|giggling|giggle|chuckling|hilarious",
  love: "loving|loves|affection|affectionate|heart eyes|hearts|romantic|kissing|kiss|adoration|cuddling",
  grateful: "gratitude|thanks|thank you|thankyou|thankful|appreciate|appreciation|merci|gracias",
  proud: "pride|proudly|so proud|nailed it|i did it",
  relieved: "relief|phew|whew|sigh of relief",
  surprised: "surprise|astonished|startled|shocked|shocking|gasp|gasps|gasping|omg|whoa|no way",
  confused: "confusion|puzzled|bewildered|perplexed|huh|what is happening|what is going on|question marks",
  curious: "curiosity|inquisitive|peeking|peeks|investigating",
  thoughtful: "thinking|think|thinks|pondering|ponder|hmm|wondering|contemplating|contemplative",
  nervous: "nerves|anxious|anxiety|stressed|worried|worry|nail biting|sweating",
  sad: "sadness|unhappy|cry|crying|cries|sobbing|heartbroken|broken heart|teary",
  frustrated: "frustration|annoyed|annoyance|facepalm|face palm|exasperated|ugh",
  bored: "boredom|boring|uninterested",
  tired: "sleepy|exhausted|exhaustion|sleeping|asleep|yawn|yawning|napping|snoozing",
  calm: "relaxed|relaxing|relax|peaceful|chilling|chill|serene|cozy|tranquil",
  impressed: "amazed|amazing|awe|wow|mind blown|mindblown|incredible",
  skeptical: "sceptical|skepticism|suspicious|doubt|doubtful|side eye|sideeye|raised eyebrow",
  embarrassed: "embarrassment|awkward|blushing|cringe|shy|oops",
  supportive: "support|encouraging|encouragement|you got this|believe in you|well done|good job|great job|hug|hugs|hugging",
  playful: "playing|plays|silly|goofy|playfully|mischievous|teasing|winking",
  impatient: "impatience|tapping foot|hurry up|still waiting",
  disappointed: "disappointment|disappointing|let down|disappointedly",
  shocked: "shock|shocking|stunned|speechless|jaw drop|jaw dropped|jaw dropping",
  angry: "anger|furious|rage|angrily",
  scared: "scary|afraid|frightened|terrified|fear|panic|panicking",
};

const topics: Record<string, string> = {
  cute: "adorable|kawaii|precious",
  funny: "comedy|hilarious|lol",
  birthday: "birthdays|bday",
  "good night": "goodnight|sweet dreams|bedtime|gn",
  "good morning": "morning|goodmorning|rise and shine",
  "good luck": "fingers crossed|wish me luck",
  encouragement: "you can do it|you got this|you ve got this|way to go|well done|good job|great job|keep going",
  celebration: "celebrate|celebrates|celebrating|congrats|congratulations|party|confetti|victory|win|winning|success|cheers|hooray|yay|woohoo|we did it",
  approval: "approve|approved|agree|agreed|agreement|thumbs up|thumb up|thumbsup|yes|nodding|nods|ok|okay|absolutely",
  applause: "clap|claps|clapping|applaud|applauding|standing ovation|bravo",
  greeting: "hello|hi|hey|greetings|wave|waves|waving|welcome",
  farewell: "bye|good bye|goodbye|see you",
  waiting: "wait|waits|loading|impatient|patience|patiently|watching clock",
  working: "work|typing|coding|programming|keyboard|laptop|computer",
  refusal: "nope|no way|thumbs down|shakes head|shaking head|disagree",
  dance: "dances|dancing|dancer|grooving|boogie",
  hug: "hugs|hugging|cuddle|cuddles|cuddling|embrace",
  "high five": "highfive|high fives|high fiving",
  facepalm: "face palm|facepalming",
  shrug: "shrugging|shrugs|idk|i don t know",
};

// Expand subjects only when indexing. A corgi is a dog, but a dog need not be a corgi.
const categories = {
  food: "eating|eats|snack|pizza|cake|yogurt|ice cream",
  music: "sings|singing|guitar|piano|violin|musical|headphones",
  dog: "dogs|doggy|doggo|puppy|puppies|pup|pups|corgi|retriever|husky|shiba|samoyed|poodle|goldendoodle|beagle|bulldog|dachshund",
  cat: "cats|kitty|kittens|kitten|kitties|feline|tabby|meow",
  rabbit: "bunnies|bunny|rabbits",
  duck: "duckling|ducks|ducklings",
  marvel: "spiderman|spider man|iron man|captain america|avengers|groot|thor|hulk",
  "stranger things": "eleven|steve harrington|dustin henderson|demogorgon",
  "gilmore girls": "lorelai|rory gilmore",
  "the good place": "eleanor shellstrop|chidi anagonye",
  "the office": "michael scott|dwight schrute|jim halpert|pam beesly",
  "phineas and ferb": "phineas|doofenshmirtz|perry the platypus",
};

export function normalize(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/['’]s\b/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/\bspider man\b/g, "spiderman");
}

function vocabulary(groups: Record<string, string>) {
  const entries = new Map<string, string>();
  for (const [name, alternatives] of Object.entries(groups)) {
    for (const term of [name, ...alternatives.split("|")]) entries.set(term, name);
  }
  return entries;
}
const emotions = vocabulary(moods);
const subjects = vocabulary({ ...topics, ...categories });
const synonyms = vocabulary(topics);
export const emotionNames = Object.keys(moods);
export const emotionFor = (value: string) => emotions.get(normalize(value));

/** Match whole words and phrases, including multiword reactions such as "thumbs up". */
function labels(text: string, dictionary: Map<string, string>): string[] {
  const hits = new Set<string>();
  const words = text.split(" ");
  for (let i = 0; i < words.length; i++) {
    let phrase = "";
    for (const word of words.slice(i, i + 4)) {
      phrase = phrase ? phrase + " " + word : word;
      const match = dictionary.get(phrase);
      if (match) hits.add(match);
    }
  }
  return [...hits];
}

export function describeGif(title: string, visual?: { tags: string[]; emotions: string[] }) {
  const text = normalize([title, ...(visual?.tags ?? [])].join(" "));
  const tags = new Set([...(visual?.tags ?? []), ...labels(text, subjects)]);
  if (/\b(cat|dog|rabbit|duck|panda|bear|otter|seal|penguin|hamster|raccoon|capybara|monkey|hedgehog|frog|fox|bird|squirrel)s?\b/.test([...tags, text].join(" "))) {
    tags.add("animal");
  }
  // Frame annotations supersede title guesses, including an explicitly neutral reaction.
  const inferred = text.replace(/\b(?:not happy|not excited|no thank you|not impressed|angry birds|think not)\b/g, " ");
  // Retain searchable subject words even when no emotion can be inferred.
  for (const word of normalize(title).split(" ")) {
    if (word.length > 2 && !filler.has(word) && !["from", "this", "says", "that", "for", "meme"].includes(word)) tags.add(word);
  }
  return { tags: [...tags], emotions: visual?.emotions ?? labels(inferred, emotions) };
}

const filler = new Set(["a", "an", "the", "of", "in", "on", "and", "with", "gif", "gifs", "reaction"]);
export function searchTerms(query: string): string[][] {
  const words = normalize(query).split(" ").filter(Boolean);
  const terms: string[][] = [];
  for (let i = 0; i < words.length;) {
    const phrase = [4, 3, 2].map(n => words.slice(i, i + n).join(" "))
      .find(s => s.includes(" ") && (subjects.has(s) || emotions.has(s)));
    const key = phrase ?? words[i]!;
    i += key.split(" ").length;
    if (filler.has(key)) continue;
    const alternatives = [key];
    const topic = synonyms.get(key);
    if (topic) alternatives.push(topic);
    if (emotions.has(key) && !topic) alternatives.push(emotions.get(key)!);
    if (key.endsWith("s") && key.length > 3) alternatives.push(key.slice(0, -1));
    terms.push([...new Set(alternatives)]);
  }
  return terms;
}
