// The three lists a public name is picked from: an animal, a thing and something from nature, shown as
// Otter_Kettle_Daisy. Only ordinary, kid-safe nouns: no adjectives, no colours, no numbers, no body parts,
// no food, nothing used as an insult or as slang, so no pick of three can say anything. Read docs/SAFETY.md
// before adding a word. Never remove one: names already taken use it (a removed word only stops new picks).
"use strict";
const WORDS = [
  ["Otter", "Panda", "Koala", "Owl", "Robin", "Puffin", "Badger", "Hedgehog", "Rabbit", "Turtle", "Penguin", "Dolphin",
    "Llama", "Zebra", "Giraffe", "Donkey", "Walrus", "Moose", "Pelican", "Toucan", "Parrot", "Flamingo", "Squirrel", "Hamster",
    "Gecko", "Lemur", "Meerkat", "Kangaroo", "Wombat", "Bison", "Alpaca", "Heron", "Sparrow", "Swan", "Duck", "Octopus",
    "Narwhal", "Ladybug", "Bumblebee", "Butterfly", "Firefly", "Tortoise", "Salmon", "Lion", "Tiger", "Lobster", "Seal", "Pony"],
  ["Fork", "Spoon", "Kettle", "Teapot", "Lantern", "Pencil", "Crayon", "Button", "Mitten", "Teacup", "Umbrella", "Ladder",
    "Bucket", "Compass", "Anchor", "Kite", "Drum", "Whistle", "Pillow", "Blanket", "Basket", "Wagon", "Bicycle", "Trumpet",
    "Violin", "Banjo", "Piano", "Puzzle", "Sailboat", "Scarf", "Envelope", "Notebook", "Backpack", "Paintbrush", "Thimble", "Candle",
    "Doorbell", "Rocket", "Telescope", "Toaster", "Saucer", "Zipper", "Hammock", "Postcard", "Marble", "Robot", "Ribbon", "Bookmark"],
  ["Daisy", "Tulip", "Clover", "Fern", "Maple", "Willow", "Cedar", "Acorn", "Pinecone", "Moss", "Cloud", "Comet",
    "Breeze", "Snowflake", "Raindrop", "Rainbow", "Sunbeam", "Meadow", "Pebble", "Island", "River", "Lagoon", "Canyon", "Glacier",
    "Volcano", "Thunder", "Lily", "Lotus", "Orchid", "Sunflower", "Lavender", "Bamboo", "Cactus", "Ivy", "Rose", "Iris",
    "Magnolia", "Birch", "Aspen", "Harbor", "Waterfall", "Moonbeam", "Starlight", "Aurora", "Dewdrop", "Seashell", "Coral", "Sprout"],
].map((l) => [...new Set(l)]);
for (const l of WORDS) for (const w of l) if (!/^[A-Z][a-z]{1,11}$/.test(w)) throw new Error("bad word " + w);
module.exports = WORDS;
