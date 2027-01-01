/**
 * Reading a licence plate, as pure arithmetic.
 *
 * The two models are wired up elsewhere; everything that decides what a plate
 * says lives here, where it can be tested without a camera, a GPU or a car.
 */

/** The OCR model's character set, in the order its outputs are indexed. */
export const PLATE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_';

/** Characters the model can emit for one plate. Nine classification heads. */
export const PLATE_SLOTS = 9;

/** The padding character, emitted for slots a shorter plate does not use. */
export const PLATE_PAD = '_';

/** What the OCR model is fed: 140 wide, 70 high, greyscale, raw bytes. */
export const OCR_WIDTH = 140;
export const OCR_HEIGHT = 70;

/** What the plate detector is fed. */
export const PLATE_DETECT_SIZE = 512;

export interface PlateReading {
  text: string;
  /**
   * The least confident decision the model made about this plate, 0..1.
   *
   * Every decision, not every character: the nine heads also decide *where
   * the plate ends*, and that decision is the one that was being thrown
   * away. See {@link padConfidence}.
   */
  confidence: number;
  /** Per-character confidence, for deciding which reading of several to keep. */
  perCharacter: number[];
  /**
   * How sure the model was about the padding, where it emitted any.
   *
   * Undefined for a plate that filled all nine slots, because then it never
   * made the decision. Low means "this plate probably has another character
   * I could not read", which is precisely the failure that looks like a
   * good read. See the note on {@link agreedReading}.
   */
  padConfidence?: number;
}

/**
 * Turn the model's 9x37 scores into a plate.
 *
 * The weakest decision decides the confidence rather than the average,
 * because a plate is only as good as its worst character: one misread digit
 * is a different vehicle, and an average happily hides it behind eight
 * certain ones.
 *
 * The padding counts as a decision. Until 3.9.0 a slot that came out as `_`
 * contributed nothing at all — the character was dropped from the text and
 * its confidence was dropped with it — so a model that was *unsure whether
 * the plate had ended* reported a plate it was sure of. That is not a
 * hypothetical: a parked car on this driveway read
 *
 *     1:0.87  5:0.83  1:0.75  L:0.84  H:0.68  4:0.41  0:0.83  6:0.74  _:0.36
 *
 * twice, which published "151LH406" at 0.41 — above the floor, agreed by two
 * frames, and a registration belonging to nobody. The real plate has another
 * character after the 6, and the ninth head said so at 0.36 into a void.
 *
 * Measured against the rest of that day's frames, the two are well apart: a
 * plate that genuinely ends reads its trailing pad at 0.63 to 0.85, and a
 * truncated one reads it at a third. Counting the pad needs no new threshold
 * to separate them, because the floor the user already set does it.
 */
export function decodePlate(scores: ArrayLike<number>, slots = PLATE_SLOTS): PlateReading {
  const alphabet = PLATE_ALPHABET;
  const width = alphabet.length;
  let text = '';
  const perCharacter: number[] = [];

  const pads: number[] = [];

  for (let slot = 0; slot < slots; slot += 1) {
    let bestIndex = 0;
    let best = -Infinity;
    let total = 0;
    for (let i = 0; i < width; i += 1) {
      const value = scores[slot * width + i] ?? 0;
      total += value;
      if (value > best) {
        best = value;
        bestIndex = i;
      }
    }
    // The model softmaxes per slot already, but normalising anyway costs
    // nothing and means a model that does not cannot silently report
    // confidences above 1.
    const confidence = total > 0 ? best / total : 0;
    const character = alphabet[bestIndex] ?? PLATE_PAD;
    if (character === PLATE_PAD) pads.push(confidence);
    else {
      text += character;
      perCharacter.push(confidence);
    }
  }

  const padConfidence = pads.length ? Math.min(...pads) : undefined;
  const worstCharacter = perCharacter.length ? Math.min(...perCharacter) : 0;
  // The lower of the two. A plate is no better than the model's least sure
  // decision about it, and "it ends here" is one of those decisions.
  const confidence = Math.min(worstCharacter, padConfidence ?? 1);
  return { text, confidence, perCharacter, padConfidence };
}

/**
 * The best plate out of the detector's output.
 *
 * The end-to-end model has non-maximum suppression baked in, so this is a
 * pick rather than a filter: rows are `[_, x0, y0, x1, y1, class, score]` in
 * letterboxed pixels. Note the order — the class is column five and the score
 * is column six, which is the reverse of what most YOLO exports do and was
 * read off the model's own post-processing rather than assumed.
 */
export function bestPlateBox(
  output: ArrayLike<number>,
  rows: number,
  minScore: number,
): { x0: number; y0: number; x1: number; y1: number; score: number } | undefined {
  let best: { x0: number; y0: number; x1: number; y1: number; score: number } | undefined;
  for (let row = 0; row < rows; row += 1) {
    const at = row * 7;
    const score = output[at + 6] ?? 0;
    if (score < minScore) continue;
    if (best && score <= best.score) continue;
    best = {
      x0: output[at + 1] ?? 0,
      y0: output[at + 2] ?? 0,
      x1: output[at + 3] ?? 0,
      y1: output[at + 4] ?? 0,
      score,
    };
  }
  return best;
}

/**
 * Tidy a reading into something worth showing a person.
 *
 * Only the things that are always safe: case, stray padding, and the spaces
 * and dashes a model never emits but a person pasting one might. No attempt
 * is made to correct characters — turning an O into a 0 because plates
 * "usually" have a digit there is how a neighbour's car becomes yours.
 */
export function tidyPlate(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Whether a reading is worth believing at all.
 *
 * Length is the cheap sanity check the model cannot do for itself: it has
 * nine slots and will happily fill two of them from a road sign, a wheel arch
 * or a reflection. Real plates are longer than that everywhere this model was
 * trained.
 */
export function plausiblePlate(text: string, minLength = 4): boolean {
  if (text.length < minLength) return false;
  // All letters or all digits is far more likely to be a word on a van than
  // a registration, in every European format.
  if (!/[0-9]/.test(text)) return false;
  return true;
}

/**
 * Decide whether a new reading of the same vehicle beats the one held.
 *
 * Plates are read several times as a car moves, and the useful rule is not
 * "the most recent" or even "the most confident", but the longest confident
 * one: a plate half out of frame reads as four certain characters, and four
 * certain characters are wrong in a way that looks right.
 */
export function betterReading(candidate: PlateReading, held: PlateReading | undefined): boolean {
  if (!held) return true;
  if (candidate.text === held.text) return candidate.confidence > held.confidence;
  if (candidate.text.length !== held.text.length) {
    return candidate.text.length > held.text.length;
  }
  return candidate.confidence > held.confidence;
}

/** How many frames must agree before a plate is treated as fact. */
export const PLATE_AGREEMENT = 2;

/**
 * The reading this event is willing to stand behind, if there is one.
 *
 * A plate is published only once two separate frames have read it the same
 * way. This exists because of a measured failure, not a theory: a parked
 * Toyota reading `151-LH-4060` came back as "151LH406" with every character
 * it emitted confident — 0.58 on its weakest — because the model had
 * dropped the trailing character rather than misread it. Eight sure
 * characters out of nine look exactly like a good read, so the
 * worst-character floor cannot catch it, and `151LH406` is a plate that
 * belongs to nobody.
 *
 * Re-cropping the same plate produced "151LH406" and then "151LH400", and
 * that disagreement is the signal: a plate that is really there reads the
 * same way twice, and a guess does not. Frames of one event are nearly
 * free, so this costs a little recall on cars that pass in a single
 * keyframe and buys back the one failure that matters — a confident wrong
 * name attached to somebody's car.
 *
 * Readings below the floor are not counted at all: two readings agreeing at
 * 12% confidence agree about noise.
 */
export function agreedReading<T extends PlateReading>(
  readings: readonly T[],
  floor: number,
  needed = PLATE_AGREEMENT,
): T | undefined {
  const byText = new Map<string, T[]>();
  for (const reading of readings) {
    if (reading.confidence < floor) continue;
    const seen = byText.get(reading.text);
    if (seen) seen.push(reading);
    else byText.set(reading.text, [reading]);
  }

  let best: T | undefined;
  for (const sightings of byText.values()) {
    if (sightings.length < needed) continue;
    // Among frames that agree on the text, keep the clearest view of it.
    let clearest = sightings[0]!;
    for (const reading of sightings) {
      if (betterReading(reading, clearest)) clearest = reading;
    }
    if (betterReading(clearest, best)) best = clearest;
  }
  return best;
}

/**
 * How close the event is to having something to say, for the log.
 *
 * Without this a held-back plate looks identical to no plate at all, and
 * the question "did it see the car and not believe itself, or not see the
 * car?" is the first one asked when a plate fails to appear.
 */
export function agreementProgress(
  readings: readonly PlateReading[],
  floor: number,
): { text: string; seen: number } | undefined {
  let best: { text: string; seen: number } | undefined;
  const counts = new Map<string, number>();
  for (const reading of readings) {
    if (reading.confidence < floor) continue;
    const next = (counts.get(reading.text) ?? 0) + 1;
    counts.set(reading.text, next);
    if (!best || next > best.seen) best = { text: reading.text, seen: next };
  }
  return best;
}

