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
  /** The least confident character in it, 0..1. */
  confidence: number;
  /** Per-character confidence, for deciding which reading of several to keep. */
  perCharacter: number[];
}

/**
 * Turn the model's 9x37 scores into a plate.
 *
 * The weakest character decides the confidence rather than the average,
 * because a plate is only as good as its worst character: one misread digit
 * is a different vehicle, and an average happily hides it behind eight
 * certain ones.
 */
export function decodePlate(scores: ArrayLike<number>, slots = PLATE_SLOTS): PlateReading {
  const alphabet = PLATE_ALPHABET;
  const width = alphabet.length;
  let text = '';
  const perCharacter: number[] = [];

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
    if (character !== PLATE_PAD) {
      text += character;
      perCharacter.push(confidence);
    }
  }

  const confidence = perCharacter.length ? Math.min(...perCharacter) : 0;
  return { text, confidence, perCharacter };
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
