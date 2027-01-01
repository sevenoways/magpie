import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PLATE_ALPHABET,
  PLATE_SLOTS,
  agreedReading,
  agreementProgress,
  bestPlateBox,
  betterReading,
  decodePlate,
  plausiblePlate,
  tidyPlate,
} from '../plugins/recognise-faces/dist/plates.js';

/** Build the model's output for a plate, so the decoder can be tested
 *  without the model. `confidences` gives the winning score per character. */
function scoresFor(text, confidences = []) {
  const width = PLATE_ALPHABET.length;
  const out = new Float32Array(PLATE_SLOTS * width);
  for (let slot = 0; slot < PLATE_SLOTS; slot += 1) {
    const ch = slot < text.length ? text[slot] : '_';
    const index = PLATE_ALPHABET.indexOf(ch);
    const win = confidences[slot] ?? 0.99;
    out[slot * width + index] = win;
    // Spread the rest so each slot sums to one, as a softmax would.
    const others = (1 - win) / (width - 1);
    for (let i = 0; i < width; i += 1) if (i !== index) out[slot * width + i] = others;
  }
  return out;
}

test('a plate is read off the nine slots', () => {
  const { text } = decodePlate(scoresFor('12D12345'));
  assert.equal(text, '12D12345');
});

test('padding is not part of the plate', () => {
  // Short plates fill the remaining slots with the pad character, which is
  // in the alphabet and would otherwise be read as a letter.
  const { text } = decodePlate(scoresFor('D1234'));
  assert.equal(text, 'D1234');
  assert.equal(text.includes('_'), false);
});

test('confidence is the worst character, not the average', () => {
  // One misread digit is a different vehicle. An average hides that behind
  // the eight characters the model was sure about.
  const { confidence, perCharacter } = decodePlate(scoresFor('12D12345', [0.99, 0.99, 0.31]));
  assert.ok(Math.abs(confidence - 0.31) < 0.02, `worst character won, got ${confidence}`);
  assert.equal(perCharacter.length, 8);
});

test('a full nine-character plate is not truncated', () => {
  // Irish plates run to 251-KE-12345 and beyond. Nine is all the model has,
  // so nine had better work.
  const { text } = decodePlate(scoresFor('251KE1234'));
  assert.equal(text.length, 9);
});

test('the best box is picked by score, from the right column', () => {
  // [_, x0, y0, x1, y1, class, score]. The class is column five and the
  // score column six, the reverse of most YOLO exports — read off the
  // model's own post-processing, not assumed. Reading these the wrong way
  // round picks boxes by class id and reports a class id as a confidence.
  const rows = new Float32Array([
    0, 10, 10, 50, 30, 0, 0.42,
    0, 80, 20, 140, 45, 0, 0.91,
  ]);
  const best = bestPlateBox(rows, 2, 0.5);
  // Compared with a tolerance because the model's output is float32, which
  // cannot hold 0.91 exactly and reports 0.9100000262.
  assert.ok(Math.abs(best.score - 0.91) < 1e-6, `got ${best.score}`);
  assert.equal(best.x0, 80);
  assert.equal(best.x1, 140);
});

test('nothing above the threshold is nothing, not the least bad thing', () => {
  const rows = new Float32Array([0, 10, 10, 50, 30, 0, 0.12]);
  assert.equal(bestPlateBox(rows, 1, 0.5), undefined);
  assert.equal(bestPlateBox(new Float32Array(0), 0, 0.5), undefined);
});

test('tidying touches case and punctuation, never characters', () => {
  assert.equal(tidyPlate('12-d-12345'), '12D12345');
  assert.equal(tidyPlate(' 09 KY 1234 '), '09KY1234');
  // An O is left an O. Correcting it to a zero because plates "usually"
  // have a digit there is how a neighbour's car becomes yours.
  assert.equal(tidyPlate('1O1D2'), '1O1D2');
});

test('a scrap of text off a van is not a plate', () => {
  assert.equal(plausiblePlate('12D12345'), true);
  // Too short: the model fills slots from wheel arches and road signs.
  assert.equal(plausiblePlate('D12'), false);
  // No digits at all is a word, not a registration, in every European format.
  assert.equal(plausiblePlate('DELIVERY'), false);
  assert.equal(plausiblePlate(''), false);
});

test('the longest confident reading wins, not the most confident', () => {
  // A plate half out of frame reads as four certain characters, and four
  // certain characters are wrong in a way that looks right.
  const half = { text: '12D1', confidence: 0.99, perCharacter: [] };
  const whole = { text: '12D12345', confidence: 0.72, perCharacter: [] };
  assert.equal(betterReading(whole, half), true, 'longer beats more certain');
  assert.equal(betterReading(half, whole), false);
});

test('the same plate read again only wins by being clearer', () => {
  const dim = { text: '12D12345', confidence: 0.55, perCharacter: [] };
  const clear = { text: '12D12345', confidence: 0.88, perCharacter: [] };
  assert.equal(betterReading(clear, dim), true);
  assert.equal(betterReading(dim, clear), false);
});

test('the first reading is always kept', () => {
  assert.equal(betterReading({ text: '12D1', confidence: 0.4, perCharacter: [] }, undefined), true);
});

// ---------- agreement between frames ----------
//
// These use the readings measured off a real frame of the drive on
// 1 January 2027, because the bug they exist to stop was not hypothetical.

const reading = (text, confidence) => ({
  text,
  confidence,
  perCharacter: [...text].map(() => confidence),
});

test('one confident reading is not enough to publish a plate', () => {
  // The Toyota: every character it emitted was confident, and the plate was
  // still wrong, because a character had been dropped rather than misread.
  const seen = [reading('151LH406', 0.58)];
  assert.equal(agreedReading(seen, 0.4), undefined);
});

test('two frames reading the same plate publish it', () => {
  const seen = [reading('151LH4060', 0.58), reading('151LH4060', 0.61)];
  const agreed = agreedReading(seen, 0.4);
  assert.equal(agreed?.text, '151LH4060');
  // The clearest of the agreeing frames, not the first or the last.
  assert.equal(agreed?.confidence, 0.61);
});

test('frames that disagree publish nothing, however confident each is', () => {
  // Exactly what re-cropping the Toyota produced.
  const seen = [reading('151LH406', 0.63), reading('151LH400', 0.43)];
  assert.equal(agreedReading(seen, 0.4), undefined);
});

test('readings below the floor do not count towards agreement', () => {
  // The Skoda, read twice the same wrong way. Agreeing about noise is not
  // evidence, so the floor is applied before the counting, not after.
  const seen = [reading('262DD471', 0.18), reading('262DD471', 0.2)];
  assert.equal(agreedReading(seen, 0.4), undefined);
});

test('a plate still wins once two frames clear the floor', () => {
  const seen = [
    reading('262SO476', 0.18),
    reading('262SO476', 0.55),
    reading('262SO476', 0.49),
  ];
  assert.equal(agreedReading(seen, 0.4)?.text, '262SO476');
});

test('the agreeing plate wins over a longer one seen only once', () => {
  const seen = [
    reading('151LH4060111', 0.9),
    reading('151LH4060', 0.5),
    reading('151LH4060', 0.5),
  ];
  // betterReading alone would take the longest; agreement outranks it.
  assert.equal(agreedReading(seen, 0.4)?.text, '151LH4060');
});

test('needing one frame restores the old behaviour', () => {
  const seen = [reading('151LH406', 0.58)];
  assert.equal(agreedReading(seen, 0.4, 1)?.text, '151LH406');
});

test('progress reports the closest plate so a held read is explainable', () => {
  const seen = [reading('151LH4060', 0.58), reading('999XX1', 0.7)];
  const progress = agreementProgress(seen, 0.4);
  assert.equal(progress?.seen, 1);
  assert.equal(agreementProgress([], 0.4), undefined);
  // Noise below the floor is not reported as progress either.
  assert.equal(agreementProgress([reading('262DD471', 0.18)], 0.4), undefined);
});

/**
 * Where the plate ends is a decision too.
 *
 * The nine heads do not only say which characters are there; between them
 * they say how many. Until 3.9.0 a head that answered `_` was dropped along
 * with its confidence, so a model that was unsure whether it had reached the
 * end of the plate reported a plate it was sure of.
 *
 * The numbers below are not invented. They are the real per-slot output for a
 * car parked on the driveway on 1 January 2027, which published "151LH406" --
 * eight confident characters, two frames in agreement, and a registration
 * belonging to nobody, because the real plate has another character after the
 * 6 and the ninth head said so at 0.36 into a void.
 */
test('a plate the model was unsure had ended is not confident', () => {
  const measured = [0.87, 0.83, 0.75, 0.84, 0.68, 0.41, 0.83, 0.74, 0.36];
  const reading = decodePlate(scoresFor('151LH406', measured));

  assert.equal(reading.text, '151LH406', 'the text is still what the model said');
  assert.equal(
    reading.perCharacter.length,
    8,
    'and the per-character list still describes the characters alone',
  );
  assert.ok(Math.abs(reading.padConfidence - 0.36) < 0.02, 'the padding decision is reported');
  assert.ok(
    reading.confidence < 0.4,
    `0.36 on "does it end here" has to reach the confidence; got ${reading.confidence}`,
  );
});

test('a plate that genuinely ends stays as confident as its worst character', () => {
  // The same shape of reading with a pad the model is sure of. 0.83 is what a
  // real end-of-plate measured on that day's frames.
  const reading = decodePlate(scoresFor('12D12345', [0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.62, 0.83]));
  assert.ok(Math.abs(reading.confidence - 0.62) < 0.02, 'the worst character still decides');
});

test('a plate filling all nine slots has no padding decision to make', () => {
  const reading = decodePlate(scoresFor('251KE1234'));
  assert.equal(reading.padConfidence, undefined);
  assert.ok(reading.confidence > 0.9);
});

test('the weaker of the two decisions is the one that counts', () => {
  // Worst character 0.55, padding 0.80: the character decides.
  const character = decodePlate(scoresFor('12D1234', [0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.55, 0.8, 0.9]));
  assert.ok(Math.abs(character.confidence - 0.55) < 0.02);

  // Worst character 0.80, padding 0.55: the padding decides.
  const padding = decodePlate(scoresFor('12D1234', [0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.8, 0.55, 0.9]));
  assert.ok(Math.abs(padding.confidence - 0.55) < 0.02);
});

test('two frames agreeing on a truncated plate still publish nothing', () => {
  // The whole point. Agreement was meant to make a wrong plate impossible,
  // and a truncation that reproduces defeats it: both frames read the same
  // wrong text. The floor is what has to catch this, so the floor has to be
  // told about the padding.
  const measured = [0.87, 0.83, 0.75, 0.84, 0.68, 0.41, 0.83, 0.74, 0.36];
  const again = [0.89, 0.83, 0.69, 0.81, 0.75, 0.42, 0.9, 0.65, 0.33];
  const readings = [
    decodePlate(scoresFor('151LH406', measured)),
    decodePlate(scoresFor('151LH406', again)),
  ];

  assert.equal(readings[0].text, readings[1].text, 'they do agree, which was never the problem');
  assert.equal(agreedReading(readings, 0.4), undefined, 'and agreement is not enough to publish');
});
