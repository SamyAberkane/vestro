// Runs Vestro's sticker generation through Gemini server-side, so the real
// Gemini API key only ever lives in this function's environment — never in
// the app bundle, where it would be extractable by anyone who downloads the
// app. `verify_jwt` (the Supabase Functions default) already rejects any
// request without a valid signed-in user's token before this code runs; this
// function additionally checks the caller has an active, server-verified
// subscription (see public.has_active_premium() in supabase/schema.sql), or
// else consumes one of the account's 3 lifetime free credits (see
// public.consume_free_credit) — this call is the actual cost driver, so it's
// gated server-side, not just "is signed in".
//
// This does NOT try to cut out the exact photographed pixels — it asks
// Gemini to *redraw* the item as a clean, flat, catalog-style product shot
// (unwrinkled, symmetrical, forward-facing), the way clothing looks in
// reference apps like keyloush, even when the source photo shows it worn or
// crumpled. The client (utils/remove-background.ts) then strips the flat
// chroma-key backdrop this produces (see BackgroundKey below) down to real
// transparency.
import { createClient } from 'npm:@supabase/supabase-js@2';
import jpeg from 'npm:jpeg-js@0.4.4';
import UPNG from 'npm:upng-js@2.1.0';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const GEMINI_API_KEY = Deno.env.get('GEMINI_API_KEY');
const GEMINI_MODEL = 'gemini-3.1-flash-lite-image';
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

// Each redraw call is a real Gemini image-generation cost (~$0.03), so even a
// paying subscriber gets a monthly cap rather than unlimited calls — see
// public.photo_usage in supabase/schema.sql. A classifyOnly retry doesn't
// count toward it (no new image generated; see MONTHLY_CLASSIFY_LIMIT), but a redraw call that the model itself
// flagged "usable: false" still does — Gemini already generated (and billed)
// the image before making that call, so the cost happened either way.
const MONTHLY_PHOTO_LIMIT = 30;
// classifyOnly calls are cheap text-only requests the client only sends as a
// retry after a redraw that dropped the name/category (at most a couple per
// photo), but they still cost a Gemini call each, so they get their own cap.
const MONTHLY_CLASSIFY_LIMIT = 150;

const TIMEOUT_MS = 45000;
const MAX_RETRIES_ON_RATE_LIMIT = 1;
const DEFAULT_RETRY_DELAY_MS = 15000;
// A redraw call asks for both TEXT and IMAGE back — when Gemini answers with
// text only, that used to be treated as a final, non-retryable failure
// (NO_IMAGE), but there's no way from here to tell whether that means "this
// input is genuinely refused" (a safety block that will always recur) or
// "the model happened to produce a text-only turn this one time" (which a
// plain retry recovers, same idea as the 429 retry above). Retrying once
// costs nothing extra unless it was actually needed, and turns any purely
// stochastic misses into a success instead of a false rejection.
const MAX_RETRIES_ON_NO_IMAGE = 1;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Chroma-key backdrop, not white: a light or white garment (a cream sweater, a
// white sneaker) sits close enough to white in RGB terms that the client's
// color-distance cutout (utils/remove-background.ts) can't always tell garment
// from background, and testers saw exactly that — pale patches eaten out of
// the middle of a garment, worse on anything with a lot of folds (a full-body
// dress).
//
// But no single key color is safe for every garment: magenta was chosen as
// "a color no real fabric is", and then a hot-pink t-shirt came back with its
// edges and hem eaten away, because pink sits inside the cutout's tolerance
// around magenta. So the key is picked per garment instead: the redraw is
// done on magenta first, measureKeyCollision() below checks the actual
// rendered pixels for garment areas the client would mistake for that
// backdrop, and if there are any, the item is redrawn on chroma green — the
// color farthest from pink/purple/magenta. The key actually used is returned
// to the client, which cuts against exactly that color.
type BackgroundKey = { id: 'magenta' | 'green'; hex: string; label: string; rgb: [number, number, number] };

const MAGENTA_KEY: BackgroundKey = { id: 'magenta', hex: '#FF00FF', label: 'magenta', rgb: [255, 0, 255] };
const GREEN_KEY: BackgroundKey = { id: 'green', hex: '#00FF00', label: 'green', rgb: [0, 255, 0] };

// Mirrors the client's cutout (keyOutByDominance in
// utils/remove-background.ts), which scores each pixel by how much its key
// channels exceed its other channels: at or below KEY_DOMINANCE_OPAQUE it's
// kept as garment, at KEY_DOMINANCE_CLEAR and above it's backdrop, in
// between it's treated as an edge blend and made partly transparent. Such
// in-between pixels are only legitimate as the thin blend ring where
// backdrop meets garment — any further than KEY_FRINGE_WIDTH px from real
// backdrop are garment the cutout would fade out (a pink garment on magenta).
const KEY_DOMINANCE_OPAQUE = 50;
const KEY_DOMINANCE_CLEAR = 150;
const KEY_FRINGE_WIDTH = 4;
// Share of the image's pixels that may be at risk before switching key —
// ~500 px on a 1024² render, so even a small pink logo on an otherwise
// neutral garment switches rather than coming back faded. A false positive
// only costs one extra redraw; the lower-collision render always wins.
const KEY_COLLISION_MAX_SHARE = 0.0005;
// Only attempt the green redraw if the magenta one finished within this —
// one more redraw (<= TIMEOUT_MS) must still fit in the client's
// EDGE_FUNCTION_TIMEOUT_MS (utils/remove-background.ts).
const GREEN_RETRY_BUDGET_MS = 40000;

function decodeToRgba(image: { mimeType: string; base64: string }) {
  const bytes = Uint8Array.from(atob(image.base64), (c) => c.charCodeAt(0));
  if (image.mimeType === 'image/png') {
    const decoded = UPNG.decode(bytes.buffer);
    return { rgba: new Uint8Array(UPNG.toRGBA8(decoded)[0]), width: decoded.width, height: decoded.height };
  }
  const decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
  return { rgba: decoded.data as Uint8Array, width: decoded.width, height: decoded.height };
}

/** Share of pixels, away from the backdrop/garment boundary, that the client
 * cutout could mistake for `key` — i.e. garment it would eat. */
function measureKeyCollision(image: { mimeType: string; base64: string }, key: BackgroundKey): number {
  const { rgba, width, height } = decodeToRgba(image);
  const size = width * height;
  const keyChannels = key.rgb.map((value) => value >= 128);
  const dominance = (i: number) => {
    let keyMin = 255;
    let otherMax = 0;
    for (let channel = 0; channel < 3; channel++) {
      if (keyChannels[channel]) keyMin = Math.min(keyMin, rgba[i * 4 + channel]);
      else otherMax = Math.max(otherMax, rgba[i * 4 + channel]);
    }
    return keyMin - otherMax;
  };

  // BFS distance (in px, capped) from the nearest real backdrop pixel.
  const distance = new Uint8Array(size).fill(255);
  const queue: number[] = [];
  for (let i = 0; i < size; i++) {
    if (dominance(i) >= KEY_DOMINANCE_CLEAR) {
      distance[i] = 0;
      queue.push(i);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    const next = distance[i] + 1;
    if (next > KEY_FRINGE_WIDTH) continue;
    const x = i % width;
    const neighbors = [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width];
    for (const n of neighbors) {
      if (n < 0 || n >= size || distance[n] <= next) continue;
      distance[n] = next;
      queue.push(n);
    }
  }

  let atRisk = 0;
  for (let i = 0; i < size; i++) {
    const score = dominance(i);
    if (score > KEY_DOMINANCE_OPAQUE && score < KEY_DOMINANCE_CLEAR && distance[i] > KEY_FRINGE_WIDTH) atRisk++;
  }
  return atRisk / size;
}

function redrawInstruction(key: BackgroundKey): string {
  const BACKGROUND_HEX = key.hex;
  const BACKGROUND_RGB = `RGB(${key.rgb.join(',')})`;
  return (
  'This is not a photo-editing or cutout task — do not try to trace, segment, or reconstruct the ' +
  'exact contour visible in the source photo at all. The photo just shows a single clothing item ' +
  'or accessory, possibly worn on a person, wrinkled, folded, cropped, partially hidden behind a ' +
  'hand or phone, or seen at an odd angle — all of that is irrelevant noise to ignore, not a shape ' +
  'to reproduce. Step 1: identify what type of item it is (e.g. crew-neck sweater, zip track ' +
  'jacket, t-shirt, jeans, sneaker, handbag, cap...). Step 2: from the photo, note its ' +
  'color(s) and where each color sits (e.g. light blue body with white panels on the shoulders), ' +
  'its pattern and material texture, any clearly visible logo, print, text or stitching detail ' +
  'and roughly where it sits (e.g. small logo on the left chest) — and separately, any distinctive ' +
  'cut or silhouette the item itself deliberately has as part of its design (an asymmetric hem, a ' +
  'one-shoulder or off-shoulder neckline, a wrap-style closure, a peplum, gathered or draped fabric, ' +
  'a fishtail or trumpet shape, uneven layers): that is real design information to keep, not photo ' +
  'noise to discard. Step 3: render that item from ' +
  'scratch as a real photograph, using the plain, generic, universally-recognizable flat silhouette ' +
  'shape for that exact item type — the same simple, whole shape a clothing catalog ' +
  'photo would show for that type of item, laid flat and facing forward, symmetrical by default ' +
  'unless the item\'s own design is deliberately asymmetric (per step 2) — then keep that asymmetry, ' +
  'since it is what makes the piece recognizable, rather than flattening it into a generic symmetric ' +
  'shape. This applies just as much ' +
  'to structurally complex items — bags (straps, handles, buckles, hardware, pockets), shoes, or ' +
  'anything with several parts — as to a plain garment: simplify confidently to the generic, ' +
  'recognizable template shape for that item type rather than trying to reproduce its exact ' +
  'structure, while still keeping any deliberate asymmetry or distinctive cut from step 2. Exact ' +
  'geometric accuracy is never the goal — a shopper instantly recognizing what the ' +
  'item is matters far more than matching the source photo\'s precise proportions or part layout. ' +
  'Then render the colors, ' +
  'pattern, real fabric texture and logo from step 2 onto that clean silhouette with photographic ' +
  'realism: true material texture and sheen (knit, woven cotton, nylon, leather, etc. as ' +
  'appropriate), soft natural photographic shading and folds consistent with real fabric lying ' +
  'flat, and sharp photographic focus. Even when the source material is naturally sheer, gauzy, or ' +
  'translucent (chiffon, tulle, lace, organza) and the photo shows other layers or the background ' +
  'faintly through it, render every part of the template as fully opaque here — a believable ' +
  'sheer *look* through shading, highlights and layered folds is fine and encouraged, but no pixel ' +
  'of the template may actually let the background show or blend through it, and its outer edge ' +
  'must stay a crisp, fully-opaque line against the background, never fading, feathering, or ' +
  'softening into it. The result must look like a real, professionally-shot ' +
  'product photo of that item, exactly like a high-end e-commerce listing — never a vector ' +
  'illustration, line drawing, sketch, clip art, or cartoon. Never let anything from the photo — ' +
  'a hand, a phone, a fold, a ' +
  'shadow, the body underneath, the angle it was held at — carve a notch, gap, or hole into the ' +
  'template shape; the template\'s own outline is always a single, solid, unbroken piece, full ' +
  'stop, regardless of what was hidden or awkward in the photo. The background color must never ' +
  'appear inside that outline either — no gap between a sleeve and the body, no gap between pant ' +
  'legs, nothing — every part of the template touches or overlaps its neighboring part, including ' +
  'a garment that is itself white or very pale: render its highlights and lightest folds as a ' +
  'real, slightly-shaded off-white fabric tone, never as the flat background color itself, so the ' +
  'two stay visually distinct even at their palest. Center the item on a background that is a ' +
  `completely flat, solid fill of a bright, fully-saturated chroma-key ${key.label} — the kind used in ` +
  `film/photo compositing, not a color that occurs on real fabric — hex code ${BACKGROUND_HEX}, ` +
  `${BACKGROUND_RGB}, exactly like a solid color swatch. Absolutely no gradient, no vignette, no ` +
  'shadow, no light falloff, and no blending toward white, gray, or any of the garment\'s own ' +
  'colors anywhere in the background — every single background pixel must be that exact flat ' +
  `${key.label}, with a hard, fully-opaque cutoff where the garment begins: never a soft, fading, ` +
  'feathered, or semi-transparent transition, even along a naturally sheer or wispy edge (a ' +
  'chiffon ruffle, tulle, loose threads, fringe) — draw that edge crisp and fully opaque anyway, ' +
  'exactly on the true silhouette line. The garment\'s own fabric must meet the background ' +
  'directly: never draw any outline, contour line, stroke, white border, rim, glow, or ' +
  'sticker-style margin around the item — not white, not any other color, not even a thin one. ' +
  'This is a goal to ' +
  'aim for, not a reason to refuse the item: even on a pale, voluminous, or structurally complex ' +
  'garment where a perfectly crisp edge is hard to guarantee, still render your best ' +
  'silhouette and best attempt at a clean edge — an imperfect edge is always better than not ' +
  'attempting the item at all.'
  );
}

const VestroCategories = [
  'Hauts',
  'Bas',
  'Chaussures',
  'Accessoires',
  'Robes',
  'Montres',
  'Bijoux',
  'Sacs',
  'Couvre-chefs',
  'Lunettes',
] as const;

const VestroPaletteLabels = [
  'Blanc',
  'Noir',
  'Rouge',
  'Bleu',
  'Beige',
  'Vert',
  'Gris',
  'Marron',
  'Jaune',
];

const CATEGORY_GUIDE: Record<string, string> = {
  Hauts: 'tops worn on the upper body — t-shirts, shirts, sweaters, jackets, coats, blazers, denim jackets',
  Bas: 'bottoms only, covering just the legs — pants, jeans, skirts, shorts',
  Chaussures: 'footwear of any kind — sneakers, boots, heels, sandals, flats',
  Accessoires:
    'small accessories that are not a bag, jewelry, watch, headwear, or eyewear — belts, scarves, gloves, ties',
  Robes:
    'one-piece garments covering torso and legs together in a single item — dresses, jumpsuits, rompers, overalls',
  Montres: 'wristwatches only',
  Bijoux: 'jewelry — necklaces, earrings, bracelets, rings, brooches (not wristwatches)',
  Sacs: 'bags — handbags, backpacks, totes, clutches, purses',
  'Couvre-chefs': 'headwear — hats, caps, beanies, berets',
  Lunettes: 'eyewear of any kind — sunglasses, eyeglasses, reading glasses (not jewelry)',
};

const CATEGORY_GUIDE_TEXT = VestroCategories.map(
  (category) => `"${category}" (${CATEGORY_GUIDE[category]})`
).join('; ');

const CATEGORY_DISAMBIGUATION_NOTES =
  'Common mix-ups to avoid: a jacket or coat (even denim or leather) is "Hauts", never "Bas"; a jumpsuit, ' +
  'romper or overall is "Robes" because it covers legs and torso as one piece, not "Bas" or "Hauts"; ' +
  'sunglasses and eyeglasses are "Lunettes", never "Accessoires" or "Bijoux"; a belt is "Accessoires", ' +
  'never "Bas"; sneakers, boots and sandals are always "Chaussures", never "Accessoires".';

const PHOTO_ISSUE_CODES = [
  'multiple_items',
  'cropped',
  'too_dark_or_blurry',
  'no_item_detected',
  'other',
] as const;

const METADATA_NAME_LANGUAGE = {
  fr: 'French',
  en: 'English',
  es: 'Spanish',
  it: 'Italian',
  de: 'German',
  pt: 'Portuguese (European)',
  nl: 'Dutch',
  sv: 'Swedish',
  da: 'Danish',
  nb: 'Norwegian Bokmål',
  fi: 'Finnish',
  pl: 'Polish',
  cs: 'Czech',
  ro: 'Romanian',
  hu: 'Hungarian',
  tr: 'Turkish',
  id: 'Indonesian',
} as const;

type Language = keyof typeof METADATA_NAME_LANGUAGE;

const METADATA_NAME_EXAMPLE: Record<Language, string> = {
  fr: '"Chemise blanche", "Jean droit bleu"',
  en: '"White shirt", "Straight blue jeans"',
  es: '"Camisa blanca", "Vaqueros rectos azules"',
  it: '"Camicia bianca", "Jeans dritti blu"',
  de: '"Weißes Hemd", "Blaue gerade Jeans"',
  pt: '"Camisa branca", "Calças de ganga retas azuis"',
  nl: '"Wit overhemd", "Blauwe rechte jeans"',
  sv: '"Vit skjorta", "Blå raka jeans"',
  da: '"Hvid skjorte", "Blå lige jeans"',
  nb: '"Hvit skjorte", "Blå rette jeans"',
  fi: '"Valkoinen kauluspaita", "Siniset suorat farkut"',
  pl: '"Biała koszula", "Niebieskie proste jeansy"',
  cs: '"Bílá košile", "Modré rovné džíny"',
  ro: '"Cămașă albă", "Blugi drepți albaștri"',
  hu: '"Fehér ing", "Kék egyenes farmer"',
  tr: '"Beyaz gömlek", "Mavi düz kesim kot"',
  id: '"Kemeja putih", "Jeans lurus biru"',
};

// Any app version may send any string here; unknown values fall back to English
// instead of putting "undefined" into the prompt.
function parseLanguage(value: unknown): Language {
  return typeof value === 'string' && Object.hasOwn(METADATA_NAME_LANGUAGE, value)
    ? (value as Language)
    : 'en';
}

function classificationInstruction(language: Language): string {
  return (
    'Output exactly one line of raw JSON — no markdown code fences, no commentary before or ' +
    'after — ' +
    'describing the item, in this exact shape and ' +
    'exact field order: {"category": string, "color": string, "name": string, "usable": boolean, ' +
    '"issue": string | null}. Decide the fields in that same order — category first, then color, ' +
    'then name — and let each later field build on the ones already decided (the name should ' +
    'reflect the category and color you just picked, not contradict them). Look closely at the ' +
    'item\'s silhouette, material and how it is worn before deciding — do not guess from a quick ' +
    'glance. You must always give your single best answer for every field, even if you are not ' +
    'fully certain; never leave a field vague, hedge between two options, or leave it empty.\n\n' +
    `"category" must be exactly one of these labels (use the description in parentheses to ` +
    `pick the right one when the item could fit more than one): ${CATEGORY_GUIDE_TEXT}. ` +
    `${CATEGORY_DISAMBIGUATION_NOTES}\n\n` +
    `"color" must be exactly one of: ${VestroPaletteLabels.join(', ')} — pick the single ` +
    "closest match to the item's own dominant color, ignoring the background.\n\n" +
    `"name" is a short, natural, specific product name in ${METADATA_NAME_LANGUAGE[language]} ` +
    '(2-5 words) that a shopper would recognize. First, look closely for a visible brand marker on ' +
    'the item itself — a logo, wordmark, embroidered or printed brand name, a distinctive maker\'s ' +
    'mark (like a Nike swoosh or an Adidas trefoil), or a visible hangtag/label — anywhere on the ' +
    'photo. If you can identify the brand this way with real confidence, put it first in the name ' +
    '(e.g. "Nike Windbreaker Bleu", "Adidas Jean Droit"). If there is no visible brand marker, or ' +
    'you are not genuinely confident which brand it is, leave the brand out entirely — never guess ' +
    'a brand from style alone, never state a brand you are not sure of, and it is completely fine ' +
    'for most items to have no brand in the name. After the optional brand, add the garment type ' +
    'and the one or two most distinctive traits (cut, material, pattern), e.g. ' +
    `${METADATA_NAME_EXAMPLE[language]}. It must never be empty, never be a single generic word ` +
    'like "vêtement"/"item"/"clothing", and never just restate the category label verbatim — ' +
    'always add at least one distinctive trait beyond the category.\n\n' +
    '"usable" is true only if the photo clearly shows a single, identifiable clothing item or ' +
    'accessory that can be cleanly redrawn as instructed above; false if it cannot. Default to ' +
    'true and make your best attempt whenever the item type, its color and its shape are at all ' +
    'discernible — false is only for a real, blocking problem, never a cautious fallback when you ' +
    'are just not fully certain of every detail. In particular, none of these are reasons to mark ' +
    'it false: the background is busy; the item is worn on a person; the item is a similar or ' +
    'near-matching color to its background (e.g. a white or cream item on a white background, or ' +
    'a photo already shot on white/light like a commercial product photo) — redraw its silhouette ' +
    'and shading as best you can instead of rejecting it; the item is pale, white, or has a lot of ' +
    'volume, folds or drape (a full dress, anything structurally complex) that might make a ' +
    'perfectly crisp edge against the flat backdrop hard to guarantee — do your best ' +
    'approximate redraw and silhouette anyway, an imperfect edge is never a reason to refuse; the ' +
    'item is shown as a matching pair or set the way it is normally sold or worn (e.g. two shoes, a ' +
    'pair of gloves, a set of earrings) — that is one listing, not multiple items, so redraw one ' +
    'representative piece from it, never "multiple_items" for this; the item has a lot of visible ' +
    'structure (straps, buckles, hardware, pockets, a bag shown at an angle with several parts ' +
    'overlapping) — simplify it to a clean, generic version of that item type instead of rejecting ' +
    'it for being complex to redraw. When usable is true, "issue" must be ' +
    `null. When usable is false, "issue" must be exactly one of: ${PHOTO_ISSUE_CODES.join(', ')} — ` +
    '"multiple_items" when more than one distinct, different garment or accessory competes for ' +
    'attention (never for a matching pair/set of the same item, that\'s explained above), ' +
    '"cropped" when the item is cut off by the frame edge, "too_dark_or_blurry" when lighting or ' +
    'focus is too poor to make out the item\'s shape or color, "no_item_detected" when no ' +
    'clothing item or accessory is visible at all, and "other" for any other real problem.'
  );
}

// Used to retry just the JSON classification, without asking Gemini to redraw
// the item again — the redraw is the slow, expensive part of the call, and
// when the first pass already produced a usable image but dropped the name
// or category, redoing the whole image for a second time roughly doubles the
// user's wait for no benefit. The already-generated image is kept as-is; only
// the missing text fields are filled in from this lighter follow-up.
function buildClassifyOnlyPrompt(language: Language): string {
  return (
    'You are looking at a clothing item or accessory in a photo, the same kind of source photo ' +
    'used for the Vestro app\'s catalog — it may be worn on a person, wrinkled, folded, cropped, ' +
    'partially hidden, or seen at an odd angle; ignore all of that noise and focus only on ' +
    "identifying the item itself. " + classificationInstruction(language)
  );
}

// ---------------------------------------------------------------------------
// Multi-item photos: a photo of a whole outfit. Detect first (cheap text
// call), let the user pick, then render every chosen item in ONE image call
// laid out as a flat-lay on the chroma-key backdrop — the same image cost as a
// single item — and locate each item with a second text call so the client
// can cut them apart.

const MAX_MULTI_ITEMS = 8;
const MAX_ITEM_DESCRIPTION = 400;

function detectionInstruction(language: Language): string {
  return (
    'You are looking at a photo for a digital wardrobe app. It may show a single clothing item or ' +
    'accessory, a person wearing a whole outfit, or several items laid out. List every distinct ' +
    'clothing item or accessory a user would want to add to their wardrobe from this photo. ' +
    'Include an item only if it is clearly visible and identifiable — enough of it shows to tell its ' +
    'type, color and main details. Skip anything mostly hidden, cut off so much its type is unclear, ' +
    'or tiny and indistinct (a barely visible ring, a sock edge, a strap). Never list the same item ' +
    'twice and never invent one. A matching pair or set (two shoes, earrings, gloves) is ONE item. ' +
    'Only things worn or carried as fashion count: underwear, the person\'s skin, hair or tattoos, ' +
    'and objects like a phone, book, notebook, drink or umbrella are never items. At most ' +
    `${MAX_MULTI_ITEMS} items, keeping the most visible ones, ordered from head to toe.\n\n` +
    'Output exactly one line of raw JSON — no markdown code fences, no commentary — in this shape: ' +
    '{"usable": boolean, "issue": string | null, "items": [{"category": string, "color": string, ' +
    '"name": string, "describe": string, "pinkOrPurple": boolean}]}.\n\n' +
    `"category" must be exactly one of: ${CATEGORY_GUIDE_TEXT}. ${CATEGORY_DISAMBIGUATION_NOTES} ` +
    'Category follows what the item is, not where it is worn: sunglasses pushed up on the head are ' +
    'still "Lunettes".\n\n' +
    `"color" must be exactly one of: ${VestroPaletteLabels.join(', ')} — the closest match to the ` +
    "item's own dominant color.\n\n" +
    `"name" is a short, natural, specific product name in ${METADATA_NAME_LANGUAGE[language]} ` +
    `(2-5 words), e.g. ${METADATA_NAME_EXAMPLE[language]}. Put a brand first only when a logo, ` +
    'wordmark or maker\'s mark on the item makes it certain; never guess a brand from style alone. ' +
    'Never a single generic word, never just the category label.\n\n' +
    '"describe" is a precise English description for an artist who will redraw this exact item ' +
    'without seeing anything else: item type and cut, its colors and where each sits, pattern, ' +
    'material, and any logo, print or text with its position. One or two sentences.\n\n' +
    '"pinkOrPurple" is true when any noticeable part of the item is pink, fuchsia, magenta, purple, ' +
    'violet, plum, burgundy-purple or lilac, false otherwise.\n\n' +
    '"usable" is false only when no clothing item or accessory can be identified at all (issue ' +
    '"no_item_detected") or the photo is too dark or blurry to make anything out (issue ' +
    '"too_dark_or_blurry"); otherwise true with issue null. Several items is never a problem.'
  );
}

function multiRedrawInstruction(items: string[]): (key: BackgroundKey) => string {
  const list = items.map((item, index) => `${index + 1}. ${item}`).join('\n');
  return (key) =>
    `Render exactly these ${items.length} items from the photo — nothing else, never an extra ` +
    `piece:\n${list}\n` +
    'Render each one from scratch as a separate real, professionally-shot e-commerce product ' +
    'photograph: the plain, generic, front-facing catalog silhouette of that item type, laid flat, ' +
    'with the true colors, pattern, fabric texture and any logo, print or text described above and ' +
    'visible in the photo, keeping any deliberate design detail (asymmetric cut, distressing, ' +
    'patches). Ignore everything else in the photo — the person, the body, the pose, other ' +
    'clothes, hands, the background: never let any of it carve a notch, gap or hole into an item. ' +
    'A pair (shoes, earrings, gloves) is a single item shown as its two pieces side by side, close ' +
    'together. Shoes are always shown from the side, in profile — the two shoes side by side, one ' +
    'slightly behind the other — never from above and never from the front or back. No person, no ' +
    'hanger, no mannequin, no packaging, no tags.\n' +
    `Lay the ${items.length} items out as a flat-lay that fills the whole frame: every item ` +
    'complete and uncropped, and each one as large as possible — together the items should cover ' +
    'most of the image; small pieces (jewelry, a watch, glasses) are shown enlarged and close up so ' +
    'their thin parts (chains, bands, frames) are drawn thick and clearly — while keeping a clear ' +
    'gap of background between any two items: arrange them as a loose grid, each item alone in its ' +
    'own area of the frame, so items never touch, overlap, layer or cast shadows on each other — a ' +
    'jacket and the top worn under it are two separate items side by side, never one inside the ' +
    'other. Every item is fully opaque with a crisp, ' +
    'hard edge — even sheer or lacy fabric is rendered opaque with a sheer look through shading — ' +
    'and the background color never appears inside an item\'s outline (no gap between a sleeve and ' +
    'the body or between trouser legs). White or pale items get real, slightly shaded off-white ' +
    'tones. Never draw any outline, contour, white border, rim or glow around an item.\n' +
    `The background is a completely flat, solid fill of bright chroma-key ${key.label}, hex ` +
    `${key.hex}, RGB(${key.rgb.join(',')}): no gradient, no vignette, no shadow, no texture, no ` +
    'light falloff. Photographic realism only — never a drawing, illustration, sketch or cartoon.';
}

function boxInstruction(items: string[]): string {
  const list = items.map((item, index) => `${index + 1}. ${item}`).join('\n');
  return (
    'This image is a flat-lay of separate items on a flat chroma-key background. It is meant to ' +
    `contain exactly these items:\n${list}\n` +
    'Output exactly one line of raw JSON — no code fences — an array with one entry per listed ' +
    'item, in the same order: {"index": number, "box_2d": [ymin, xmin, ymax, xmax]} with ' +
    'coordinates normalized to 0-1000, the box tightly enclosing the whole item (both pieces for a ' +
    'pair). If an item is not in the image, use "box_2d": null.'
  );
}

/** Prepended to the single-item prompts when the user picked one item out of a multi-item photo. */
function focusPrefix(focus: string): string {
  return (
    'The photo may show several clothing items or accessories. Only this one matters: ' +
    `"${focus}". Treat every other item in the photo as irrelevant background noise. `
  );
}

function sanitizeDescription(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim().slice(0, MAX_ITEM_DESCRIPTION);
  return text.length > 0 ? text : null;
}

function extractJson(text: string | undefined): unknown {
  if (!text) return null;
  const cleaned = text.replace(/```(?:json)?/g, '').trim();
  const start = cleaned.search(/[[{]/);
  if (start < 0) return null;
  const open = cleaned[start];
  const end = cleaned.lastIndexOf(open === '{' ? '}' : ']');
  if (end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

type DetectedItem = { category: string; color: string | null; name: string; describe: string; pinkOrPurple: boolean };

function normalizeDetection(raw: unknown): { usable: boolean; issue: string | null; items: DetectedItem[] } {
  const object = (raw ?? {}) as Record<string, unknown>;
  const items: DetectedItem[] = [];
  for (const entry of Array.isArray(object.items) ? object.items : []) {
    const item = (entry ?? {}) as Record<string, unknown>;
    const describe = sanitizeDescription(item.describe);
    const name = sanitizeDescription(item.name)?.slice(0, 80);
    if (!describe || !name) continue;
    const category =
      VestroCategories.find((c) => c.toLowerCase() === String(item.category ?? '').toLowerCase()) ?? 'Accessoires';
    const color = VestroPaletteLabels.find((c) => c.toLowerCase() === String(item.color ?? '').toLowerCase()) ?? null;
    items.push({ category, color, name, describe, pinkOrPurple: item.pinkOrPurple === true });
    if (items.length >= MAX_MULTI_ITEMS) break;
  }
  const usable = items.length > 0 && object.usable !== false;
  const issue = usable ? null : typeof object.issue === 'string' ? object.issue : 'no_item_detected';
  return { usable, issue, items };
}

function normalizeBoxes(raw: unknown, count: number): (number[] | null)[] {
  const boxes: (number[] | null)[] = Array.from({ length: count }, () => null);
  if (!Array.isArray(raw)) return boxes;
  raw.forEach((entry, position) => {
    const box = (entry ?? {}) as Record<string, unknown>;
    const coords = box.box_2d;
    if (!Array.isArray(coords) || coords.length !== 4 || !coords.every((v) => typeof v === 'number')) return;
    // The model numbers the list from 1 or from 0; fall back to array order.
    let index = typeof box.index === 'number' ? box.index : position;
    if (raw.length === count && (raw as any[]).every((e) => typeof e?.index === 'number')) {
      const min = Math.min(...(raw as any[]).map((e) => e.index));
      index = (box.index as number) - min;
    }
    if (index < 0 || index >= count || boxes[index]) index = position;
    if (index < count) boxes[index] = (coords as number[]).map((v) => Math.max(0, Math.min(1000, v)));
  });
  return boxes;
}

// The client cuts a multi render apart by connected shapes (MultiItemSplitter
// in the Swift app): each opaque shape goes to the item box covering at least
// half of it. Items the model drew touching merge into one shape that fits no
// box and are lost, so the server runs the same split and redraws when an item
// would come out missing. Constants mirror the client.
const SPLIT_SOLID_ALPHA = 24;
const SPLIT_MIN_OVERLAP = 0.5;
const SPLIT_BOX_MARGIN = 15;
const MULTI_MAX_ATTEMPTS = 3;
// Gemini images one multi render may cost in all (redraws and key switches
// included): never more than drawing each item on its own would, with a floor
// of 2 so a two-piece outfit still gets one second chance.
const multiImageBudget = (itemCount: number) => Math.max(2, itemCount);
// Start another attempt only while one more (redraw + boxes) still fits the
// client's 90 s timeout.
const MULTI_RETRY_BUDGET_MS = 45000;

/** How many of the boxed items the client's split would actually find. */
function countSeparatedItems(
  image: { mimeType: string; base64: string },
  key: BackgroundKey,
  boxes: (number[] | null)[]
): number {
  const { rgba, width, height } = decodeToRgba(image);
  const size = width * height;
  const keyChannels = key.rgb.map((value) => value >= 128);
  // Client alpha: 255 up to KEY_DOMINANCE_OPAQUE, fading to 0 at KEY_DOMINANCE_CLEAR.
  const solid = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    let keyMin = 255;
    let otherMax = 0;
    for (let channel = 0; channel < 3; channel++) {
      if (keyChannels[channel]) keyMin = Math.min(keyMin, rgba[i * 4 + channel]);
      else otherMax = Math.max(otherMax, rgba[i * 4 + channel]);
    }
    const score = keyMin - otherMax;
    const alpha = score <= KEY_DOMINANCE_OPAQUE
      ? 255
      : score >= KEY_DOMINANCE_CLEAR
        ? 0
        : Math.floor((255 * (KEY_DOMINANCE_CLEAR - score)) / (KEY_DOMINANCE_CLEAR - KEY_DOMINANCE_OPAQUE));
    solid[i] = alpha > SPLIT_SOLID_ALPHA ? 1 : 0;
  }

  const pixelBoxes = boxes.map((box) => {
    if (!box) return null;
    const m = SPLIT_BOX_MARGIN;
    const x0 = ((box[1] - m) / 1000) * width, x1 = ((box[3] + m) / 1000) * width;
    const y0 = ((box[0] - m) / 1000) * height, y1 = ((box[2] + m) / 1000) * height;
    return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
  });

  const found = new Set<number>();
  const labels = new Int32Array(size).fill(-1);
  const queue = new Int32Array(size);
  let shapeId = 0;
  for (let start = 0; start < size; start++) {
    if (labels[start] >= 0 || !solid[start]) continue;
    let head = 0, tail = 0;
    queue[tail++] = start;
    labels[start] = shapeId;
    let minX = width, minY = height, maxX = -1, maxY = -1;
    while (head < tail) {
      const i = queue[head++];
      const x = i % width, y = (i - x) / width;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if ((dx === 0 && dy === 0) || nx < 0 || nx >= width) continue;
          const n = ny * width + nx;
          if (labels[n] < 0 && solid[n]) {
            labels[n] = shapeId;
            queue[tail++] = n;
          }
        }
      }
    }
    shapeId++;

    const rectW = maxX - minX + 1, rectH = maxY - minY + 1;
    const rectArea = rectW * rectH;
    let best = -1, bestScore = SPLIT_MIN_OVERLAP, bestBoxArea = Infinity;
    pixelBoxes.forEach((box, b) => {
      if (!box) return;
      const iw = Math.min(minX + rectW, box.x1) - Math.max(minX, box.x0);
      const ih = Math.min(minY + rectH, box.y1) - Math.max(minY, box.y0);
      if (iw <= 0 || ih <= 0) return;
      const score = (iw * ih) / rectArea;
      const boxArea = (box.x1 - box.x0) * (box.y1 - box.y0);
      if (score > bestScore + 0.001 || (Math.abs(score - bestScore) <= 0.001 && boxArea < bestBoxArea)) {
        best = b; bestScore = score; bestBoxArea = boxArea;
      }
    });
    if (best >= 0) found.add(best);
  }
  return found.size;
}

type RequestBody = {
  language?: string;
  mimeType: string;
  base64: string;
  // Skips the (slow) image redraw and only asks Gemini to classify the photo
  // it's already shown — see buildClassifyOnlyPrompt.
  classifyOnly?: boolean;
  // Backdrop keys this client can cut against. Builds from before
  // per-garment keys existed don't send it and only understand magenta, so
  // they must never be handed a green-backed image.
  backgroundKeys?: string[];
  // Multi-item flow (Swift app from 2.3): `detect` lists every item in the
  // photo (text only, no credit); `items` renders the chosen ones together
  // on one backdrop for 1 credit; `focus` renders just one of them through
  // the normal single-item path. Older builds send none of these.
  detect?: boolean;
  items?: string[];
  focus?: string;
  // Detection saw pink/purple pieces: render on green first (see redrawWithBestKey).
  preferGreen?: boolean;
};

function currentPeriodStart(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryDelayMs(message: string): number {
  const match = message.match(/retry in ([\d.]+)s/i);
  return match ? Math.ceil(parseFloat(match[1]) * 1000) : DEFAULT_RETRY_DELAY_MS;
}

// `modalities` is explicit and single-purpose per call now — this function
// used to be asked for TEXT+IMAGE together in one call (image redraw plus
// its JSON classification, interleaved), which is what caused most of the
// NO_IMAGE failures reported: Gemini would satisfy the "output JSON" half of
// the prompt, treat that as a complete turn (finishReason "STOP", no safety
// block, just... stopping), and never get to the image at all. Every caller
// now asks for exactly one modality — an image-only redraw call, or a
// text-only classification call — removing the model's opportunity to
// consider a text-only response "done" when an image was actually required.
async function callGemini(
  mimeType: string,
  base64: string,
  prompt: string,
  modalities: ('TEXT' | 'IMAGE')[],
  imageConfig?: Record<string, string>
) {
  const wantsImage = modalities.includes('IMAGE');
  const wantsText = modalities.includes('TEXT');
  const maxAttempts = Math.max(MAX_RETRIES_ON_RATE_LIMIT, MAX_RETRIES_ON_NO_IMAGE);

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const response = await fetch(`${GEMINI_ENDPOINT}?key=${GEMINI_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: base64 } }] }],
          generationConfig: {
            responseModalities: modalities,
            // A consistent, non-creative classifier for the JSON fields
            // benefits from a low temperature, which cuts down on the model
            // hedging into a vague name or the wrong category from run to
            // run — the redraw itself still has enough freedom to reinterpret
            // the garment as a flat product shot.
            temperature: 0.3,
            ...(imageConfig ? { imageConfig } : {}),
          },
        }),
        signal: controller.signal,
      });

      const json = await response.json();

      if (response.status === 429 && attempt < MAX_RETRIES_ON_RATE_LIMIT) {
        const retryDelayMs = parseRetryDelayMs(json?.error?.message ?? '');
        await delay(retryDelayMs);
        continue;
      }

      if (!response.ok) {
        const detail = json?.error?.message ?? JSON.stringify(json).slice(0, 300);
        // `code` is the Gemini HTTP status, surfaced to the end user as a
        // short reportable code (e.g. "429") instead of `detail`, which can
        // contain internal/billing detail (API quota, project billing state)
        // that shouldn't be shown to a tester — see PhotoIssue.technical_error.
        return {
          status: 'error' as const,
          message: `HTTP ${response.status} — ${detail}`,
          code: String(response.status),
        };
      }

      const candidate = json?.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      const imagePart = parts.find((part: any) => part.inlineData || part.inline_data);
      const inline = imagePart?.inlineData ?? imagePart?.inline_data;
      const textPart = parts.find((part: any) => typeof part.text === 'string')?.text;

      if (wantsImage && !inline?.data) {
        // Distinguishes a genuine content/safety refusal (which will recur
        // identically on retry — no point spending one) from Gemini simply
        // producing a text-only turn this one time (which a retry usually
        // recovers, same logic as the 429 branch above). promptFeedback is
        // set when the INPUT itself got blocked before generation ever ran;
        // candidate.finishReason (e.g. "SAFETY", "RECITATION") is set when
        // generation started but was cut short — either one, when present,
        // means retrying is pointless and only wastes a call.
        const blockReason = json?.promptFeedback?.blockReason;
        const finishReason = candidate?.finishReason;
        const isRefusal = Boolean(blockReason) || (finishReason && finishReason !== 'STOP');
        const diagnostic = [blockReason && `blockReason=${blockReason}`, finishReason && `finishReason=${finishReason}`]
          .filter(Boolean)
          .join(', ');

        if (!isRefusal && attempt < MAX_RETRIES_ON_NO_IMAGE) {
          continue;
        }

        return {
          status: 'error' as const,
          message:
            `Réponse Gemini sans image${diagnostic ? ` (${diagnostic})` : ''}` +
            `${textPart ? ` — texte reçu: "${textPart.slice(0, 200)}"` : ''}`,
          code: 'NO_IMAGE',
        };
      }

      if (wantsText && !textPart) {
        return { status: 'error' as const, message: 'Réponse Gemini sans texte', code: 'NO_TEXT' };
      }

      return {
        status: 'success' as const,
        image: inline?.data
          ? { mimeType: inline.mimeType ?? inline.mime_type ?? 'image/png', base64: inline.data as string }
          : undefined,
        text: textPart as string | undefined,
        message: 'OK',
      };
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const code = error instanceof Error && error.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
      return { status: 'error' as const, message, code };
    } finally {
      clearTimeout(timeout);
    }
  }

  return { status: 'error' as const, message: 'Échec après nouvelles tentatives', code: 'RETRY_EXHAUSTED' };
}

// Redraws on magenta, then — when the client can cut against green — checks
// the render for garment the magenta cutout would eat and, if any, redraws
// on green and keeps whichever render collides less (see BackgroundKey).
// The green retry is skipped when the first redraw was already slow, so the
// whole request stays inside the client's timeout; a slow magenta result
// still beats a timeout.
async function redrawWithBestKey(
  mimeType: string,
  base64: string,
  allowGreen: boolean,
  instructionFor: (key: BackgroundKey) => string = redrawInstruction,
  imageConfig?: Record<string, string>,
  startOnGreen = false,
  // False when the caller has no image left in its budget for the switch.
  allowKeySwitch = true
) {
  const startedAt = Date.now();
  // Starting on green is only a hint (the photo has pink/purple pieces); the
  // collision check below still switches back if green turns out worse.
  const firstKey = startOnGreen && allowGreen ? GREEN_KEY : MAGENTA_KEY;
  const otherKey = firstKey === GREEN_KEY ? MAGENTA_KEY : GREEN_KEY;
  let key = firstKey;
  let imageResult = await callGemini(mimeType, base64, instructionFor(key), ['IMAGE'], imageConfig);
  let magentaCollision: number | null = null;
  let greenCollision: number | null = null;
  let imageCalls = 1;

  if (imageResult.status === 'success' && imageResult.image && allowGreen && allowKeySwitch) {
    try {
      const firstCollision = measureKeyCollision(imageResult.image, firstKey);
      if (firstKey === GREEN_KEY) greenCollision = firstCollision;
      else magentaCollision = firstCollision;
      const elapsed = Date.now() - startedAt;
      if (firstCollision > KEY_COLLISION_MAX_SHARE && elapsed < GREEN_RETRY_BUDGET_MS) {
        console.log(`[edit-clothing-photo] garment collides with ${firstKey.id} (${firstCollision}), redrawing on ${otherKey.id}`);
        const otherResult = await callGemini(mimeType, base64, instructionFor(otherKey), ['IMAGE'], imageConfig);
        imageCalls++;
        if (otherResult.status === 'success' && otherResult.image) {
          const otherCollision = measureKeyCollision(otherResult.image, otherKey);
          if (otherKey === GREEN_KEY) greenCollision = otherCollision;
          else magentaCollision = otherCollision;
          if (otherCollision < firstCollision) {
            key = otherKey;
            imageResult = otherResult;
          }
        }
      }
    } catch (error) {
      // An undecodable image just means no key check — never a failure.
      console.error('[edit-clothing-photo] key collision check failed', error);
    }
  }

  return { key, imageResult, magentaCollision, greenCollision, imageCalls, ms: Date.now() - startedAt };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS });
  }

  if (!GEMINI_API_KEY) {
    return new Response(
      JSON.stringify({ status: 'error', message: 'GEMINI_API_KEY non configuré côté serveur', code: 'CONFIG' }),
      { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  }

  let refundReservation: (() => Promise<void>) | null = null;

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ status: 'error', message: 'Non authentifié', code: 'AUTH' }), {
        status: 401,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const callerClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const {
      data: { user },
      error: userError,
    } = await callerClient.auth.getUser();
    if (userError || !user) {
      return new Response(JSON.stringify({ status: 'error', message: 'Non authentifié', code: 'AUTH' }), {
        status: 401,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const { data: isPremium, error: premiumError } = await callerClient.rpc('has_active_premium');
    if (premiumError) {
      return new Response(
        JSON.stringify({ status: 'error', message: 'Vérification de l\'abonnement impossible', code: 'SERVER' }),
        { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
      );
    }

    const body: RequestBody = await req.json();

    if (!body.mimeType || !body.base64) {
      return new Response(JSON.stringify({ status: 'error', message: 'Requête invalide', code: 'BAD_REQUEST' }), {
        status: 400,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const periodStart = currentPeriodStart();
    const language = parseLanguage(body.language ?? 'fr');

    if (body.detect) {
      // Free to the user (no photo credit), but only for someone who could
      // still render afterwards, and capped like classifyOnly calls.
      if (!isPremium) {
        const [{ data: credits }, { count }] = await Promise.all([
          adminClient.from('free_photo_credits').select('used').eq('user_id', user.id).maybeSingle(),
          adminClient.from('clothing_items').select('id', { count: 'exact', head: true }).eq('user_id', user.id),
        ]);
        if ((credits?.used ?? 0) >= 3 || (count ?? 0) >= 3) {
          return new Response(
            JSON.stringify({ status: 'error', message: 'Crédits gratuits épuisés', code: 'FREE_LIMIT' }),
            { status: 403, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
          );
        }
      }
      const { data: reserved, error: reserveError } = await adminClient.rpc('reserve_usage', {
        p_user_id: user.id,
        p_period_start: periodStart,
        p_limit: MONTHLY_CLASSIFY_LIMIT,
        p_classify: true,
      });
      if (reserveError || !reserved) {
        if (reserveError) console.error('[edit-clothing-photo] reserve_usage (detect) failed', reserveError);
        return new Response(
          JSON.stringify({ status: 'error', code: 'quota_exceeded', message: 'Limite mensuelle atteinte.' }),
          { status: 429, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
        );
      }
      const detection = await callGemini(body.mimeType, body.base64, detectionInstruction(language), ['TEXT']);
      if (detection.status !== 'success') {
        return new Response(JSON.stringify(detection), {
          status: 502,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        });
      }
      const result = normalizeDetection(extractJson(detection.text));
      return new Response(JSON.stringify({ status: 'success', ...result, message: 'OK' }), {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    // Several items picked from one outfit photo: rendered together, but one
    // credit per item, like adding them one by one.
    const multiItems = body.classifyOnly
      ? []
      : (Array.isArray(body.items) ? body.items : [])
          .map(sanitizeDescription)
          .filter((item): item is string => item !== null)
          .slice(0, MAX_MULTI_ITEMS);
    const creditCount = multiItems.length >= 2 ? multiItems.length : 1;
    // Gives back `count` of the reserved credits, the lifetime free ones first.
    let refundCredits: ((count: number) => Promise<void>) | null = null;

    if (body.classifyOnly) {
      if (!isPremium) {
        return new Response(
          JSON.stringify({ status: 'error', message: 'Abonnement requis', code: 'SUBSCRIPTION' }),
          { status: 403, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
        );
      }
      const { data: reserved, error: reserveError } = await adminClient.rpc('reserve_usage', {
        p_user_id: user.id,
        p_period_start: periodStart,
        p_limit: MONTHLY_CLASSIFY_LIMIT,
        p_classify: true,
      });
      if (reserveError) {
        console.error('[edit-clothing-photo] reserve_usage (classify) failed', reserveError);
        return new Response(
          JSON.stringify({ status: 'error', message: 'Erreur serveur', code: 'SERVER' }),
          { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
        );
      }
      if (!reserved) {
        return new Response(
          JSON.stringify({ status: 'error', code: 'quota_exceeded', message: 'Limite mensuelle atteinte.' }),
          { status: 429, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
        );
      }
    } else {
      // Reserved atomically before the Gemini call, all or nothing, so
      // parallel requests can't overspend: premium spends the month's credits,
      // then any lifetime free credits left; a free account only its free
      // credits, within its item slots (see reserve_photo_credits).
      const { data: reservation, error: reserveError } = await adminClient.rpc('reserve_photo_credits', {
        p_user_id: user.id,
        p_period_start: periodStart,
        p_limit: MONTHLY_PHOTO_LIMIT,
        p_count: creditCount,
      });
      if (reserveError) {
        console.error('[edit-clothing-photo] reserve_photo_credits failed', reserveError);
        return new Response(
          JSON.stringify({ status: 'error', message: 'Erreur serveur', code: 'SERVER' }),
          { status: 500, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
        );
      }
      if (!reservation) {
        return isPremium
          ? new Response(
              JSON.stringify({
                status: 'error',
                code: 'quota_exceeded',
                message: creditCount > 1
                  ? `Pas assez de crédits IA ce mois-ci pour ${creditCount} pièces.`
                  : `Limite de ${MONTHLY_PHOTO_LIMIT} crédits IA par mois atteinte — réessaie le mois prochain.`,
              }),
              { status: 429, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
            )
          : new Response(
              JSON.stringify({ status: 'error', message: 'Crédits gratuits épuisés', code: 'FREE_LIMIT' }),
              { status: 403, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
            );
      }
      const held = {
        monthly: Number((reservation as Record<string, unknown>).monthly) || 0,
        free: Number((reservation as Record<string, unknown>).free) || 0,
      };
      refundCredits = async (count: number) => {
        const free = Math.min(held.free, Math.max(count, 0));
        const monthly = Math.min(held.monthly, Math.max(count, 0) - free);
        if (free + monthly === 0) return;
        held.free -= free;
        held.monthly -= monthly;
        const { error } = await adminClient.rpc('refund_photo_credits', {
          p_user_id: user.id,
          p_period_start: periodStart,
          p_monthly: monthly,
          p_free: free,
        });
        if (error) console.error('[edit-clothing-photo] refund_photo_credits failed', error);
      };
      refundReservation = () => refundCredits!(creditCount);
    }

    if (body.classifyOnly) {
      const result = await callGemini(
        body.mimeType,
        body.base64,
        buildClassifyOnlyPrompt(parseLanguage(body.language ?? 'fr')),
        ['TEXT']
      );
      return new Response(JSON.stringify(result), {
        status: result.status === 'success' ? 200 : 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    const allowGreen = Boolean(body.backgroundKeys?.includes(GREEN_KEY.id));

    if (multiItems.length >= 2) {
      // One image for all the chosen items, square so a mix of tall (jeans)
      // and wide (a cap) pieces all get room. The model sometimes draws items
      // touching (the client would lose them): then another attempt, within
      // the image budget, and the attempt with the most items wins.
      const startedAt = Date.now();
      type MultiAttempt = { key: BackgroundKey; image: { mimeType: string; base64: string }; boxes: (number[] | null)[]; found: number };
      let best: MultiAttempt | null = null;
      let lastFailure: unknown = null;
      let imagesLeft = multiImageBudget(multiItems.length);
      for (let attempt = 1; attempt <= MULTI_MAX_ATTEMPTS && imagesLeft > 0; attempt++) {
        if (attempt > 1 && Date.now() - startedAt > MULTI_RETRY_BUDGET_MS) break;
        const { key, imageResult, imageCalls } = await redrawWithBestKey(
          body.mimeType,
          body.base64,
          allowGreen,
          multiRedrawInstruction(multiItems),
          { aspectRatio: '1:1' },
          body.preferGreen === true,
          imagesLeft >= 2
        );
        imagesLeft -= imageCalls;
        if (imageResult.status !== 'success' || !imageResult.image) {
          lastFailure = imageResult;
          continue;
        }
        // Locating the items is best-effort: the client also splits the image
        // by its connected shapes and only uses these boxes to tell them apart.
        const boxResult = await callGemini(
          imageResult.image.mimeType,
          imageResult.image.base64,
          boxInstruction(multiItems),
          ['TEXT']
        );
        const boxes = normalizeBoxes(boxResult.status === 'success' ? extractJson(boxResult.text) : null, multiItems.length);
        let found = multiItems.length;
        try {
          found = countSeparatedItems(imageResult.image, key, boxes);
        } catch (error) {
          console.error('[edit-clothing-photo] separation check failed', error);
        }
        if (!best || found > best.found) best = { key, image: imageResult.image, boxes, found };
        if (found >= multiItems.length) break;
        console.log(`[edit-clothing-photo] multi attempt ${attempt}: ${found}/${multiItems.length} items separable, redrawing`);
      }
      if (!best) {
        await refundReservation?.();
        return new Response(JSON.stringify(lastFailure), {
          status: 502,
          headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
        });
      }
      refundReservation = null;
      // Items the client will not be able to cut out are not charged.
      if (best.found < multiItems.length) await refundCredits?.(multiItems.length - best.found);

      return new Response(
        JSON.stringify({ status: 'success', image: best.image, backgroundHex: best.key.hex, boxes: best.boxes, message: 'OK' }),
        { status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
      );
    }

    const focus = sanitizeDescription(body.focus);
    const prefix = focus ? focusPrefix(focus) : '';

    // Redraw and classification are two separate calls, deliberately never
    // combined into one TEXT+IMAGE request — see callGemini's own comment
    // for why that combination was unreliable. The redraw is the one that
    // matters for billing and for whether this counts as a usable result at
    // all; classification is best-effort on top of it, and runs in parallel
    // so a possible second redraw (below) doesn't push past the client's
    // timeout.
    const classifyPromise = callGemini(
      body.mimeType,
      body.base64,
      prefix + buildClassifyOnlyPrompt(language),
      ['TEXT']
    );

    // This inline classification is a real Gemini call on every photo, so it
    // is counted in photo_usage.classify_count like a classifyOnly call. It is
    // a counter only: the huge limit means it never refuses, and a failure to
    // count never blocks the photo.
    const { error: classifyCountError } = await adminClient.rpc('reserve_usage', {
      p_user_id: user.id,
      p_period_start: periodStart,
      p_limit: 2147483647,
      p_classify: true,
    });
    if (classifyCountError) console.error('[edit-clothing-photo] classify count failed', classifyCountError);

    const { key, imageResult } = await redrawWithBestKey(
      body.mimeType,
      body.base64,
      allowGreen,
      focus ? (key) => prefix + redrawInstruction(key) : redrawInstruction,
      undefined,
      body.preferGreen === true
    );

    if (imageResult.status !== 'success' || !imageResult.image) {
      await refundReservation?.();
      return new Response(JSON.stringify(imageResult), {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
      });
    }

    refundReservation = null;

    // Best-effort: a failed classification here still leaves a perfectly
    // usable image — the client already retries classification-only on a
    // missing name/category (see analyzeClothingPhoto in
    // utils/remove-background.ts), so there's no need to fail the whole
    // request over this half.
    const classifyResult = await classifyPromise;

    const result = {
      status: 'success' as const,
      image: imageResult.image,
      backgroundHex: key.hex,
      text: classifyResult.status === 'success' ? classifyResult.text : undefined,
      message: 'OK',
    };

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  } catch (error) {
    await refundReservation?.();
    const message = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ status: 'error', message, code: 'SERVER' }), {
      status: 400,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });
  }
});
