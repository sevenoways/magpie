/**
 * Who a face belongs to.
 *
 * A face becomes 128 numbers; two faces are the same person when those numbers
 * point in nearly the same direction. That is the whole of the matching, and
 * the only real decision is where to put the threshold — which is a decision
 * about how you would rather be wrong.
 *
 * Magpie errs towards "I don't know". Calling a stranger by a household
 * member's name is worse than leaving them unnamed: the first quietly defeats
 * the point of recognising anyone, while the second is merely unhelpful.
 */

export interface Person {
  id: string;
  name: string;
  /** Several per person: one photo of a face is one angle, one light, one day. */
  embeddings: number[][];
  /**
   * One entry per example, in step with `embeddings`: the path to the picture
   * that example came from, or null where no picture was kept.
   *
   * Recognition does not need these — the embeddings are what matching uses,
   * and this code used to delete the picture the moment a face was named, so
   * that naming somebody did not put a photograph of them on the disk for
   * good. They are kept now because a list of names with no faces beside them
   * is hard to check: there is no way to see that "Aji" is five pictures of
   * Aji and not three of him and two of a neighbour, which is exactly the
   * mistake that quietly ruins recognition. Forgetting a person deletes them.
   *
   * Index-aligned on purpose, and that is the whole of the change that made
   * this useful. It used to be a separate list of the four most recent
   * pictures, which could be shown but not acted on: a picture that was
   * obviously the wrong person could not be removed, because nothing recorded
   * which of the twelve embeddings it belonged to — and the embedding is the
   * thing doing the damage. Aji's gallery had six examples and no pictures at
   * all, so the only available repair was to forget the man entirely.
   *
   * Nulls are honest about older people, whose pictures were kept under the
   * old scheme and cannot be matched up after the fact.
   */
  photos?: (string | null)[];
  createdAt: number;
}

export interface Match {
  person: Person;
  /** Cosine similarity, 0..1 for faces that are at all alike. */
  similarity: number;
}

/**
 * Default threshold.
 *
 * SFace's own recommendation for cosine similarity is 0.363, which is tuned
 * for a benchmark where a miss and a false match cost the same. Here they do
 * not — a camera that greets a stranger by name is worse than one that says
 * "unknown" — so this sits well above it.
 *
 * 0.55, not the 0.45 it was, after a stranger at the end of the drive was
 * called Aji at 46%. Measured against the two galleries actually on disk at
 * the time:
 *
 * - One person's examples, all named deliberately from photographs, resemble
 *   each other at 0.57 to 0.61. That is what the same face in different
 *   light and at different angles scores, and it is the band a real match has
 *   to be allowed to land in.
 * - The closest pair *between* the two people was 0.45 — the old threshold
 *   exactly. A number that cannot separate two known householders from each
 *   other cannot be expected to separate either of them from a passer-by.
 *
 * So this sits in the gap: under the same-person band, above the measured
 * between-people one. It will cost some true matches, and that is the trade
 * this module says it wants to make. It is an add-on option; lower it if
 * people stop being recognised, and read {@link LEARN_THRESHOLD} first if
 * you are tempted to, because a gallery that has gone bad cannot be fixed
 * with a threshold.
 */
export const DEFAULT_THRESHOLD = 0.55;

/**
 * How sure to be before learning a face.
 *
 * A match above {@link DEFAULT_THRESHOLD} is good enough to say a name out
 * loud. It is *not* good enough to keep for ever as an example of that
 * person, and treating those two as the same question is what went wrong.
 *
 * The gallery that produced the false match held six examples of one man.
 * Only the first was ever looked at by a human; the other five were added by
 * this code, each one a sighting that had scraped past the threshold. Their
 * similarity to one another, measured afterwards, ran from 0.12 to 0.55 —
 * so by the module's own definition most of them were not the same person as
 * each other. Every bad example widened the net that caught the next one, and
 * six rounds of that turned one man into a shape that fitted half the street.
 *
 * Learning therefore demands a match as convincing as the examples a person
 * was named from: at or above the same-person band, not merely past the point
 * where a name may be spoken. A sighting that is only probably them is still
 * announced — it is just not remembered.
 */
export const LEARN_THRESHOLD = 0.6;

/** Length-normalise, so similarity is a dot product and nothing else. */
export function normalise(embedding: number[] | Float32Array): number[] {
  let sum = 0;
  for (const value of embedding) sum += value * value;
  const length = Math.sqrt(sum);
  if (!length) return Array.from(embedding, () => 0);
  return Array.from(embedding, (value) => value / length);
}

/** Cosine similarity of two embeddings, assumed normalised. */
export function similarity(a: number[], b: number[]): number {
  let total = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) total += (a[i] ?? 0) * (b[i] ?? 0);
  return total;
}

/**
 * The best match among known people, or nothing.
 *
 * A person is scored by their closest example rather than their average: an
 * average of someone photographed in daylight and in infra-red resembles
 * neither, and resembles other people more than it should.
 */
export function bestMatch(
  embedding: number[],
  people: Person[],
  threshold = DEFAULT_THRESHOLD,
): Match | undefined {
  let best: Match | undefined;

  for (const person of people) {
    for (const known of person.embeddings) {
      const score = similarity(embedding, known);
      if (score > (best?.similarity ?? -Infinity)) best = { person, similarity: score };
    }
  }

  if (!best || best.similarity < threshold) return undefined;
  return best;
}

/**
 * Whether a new example is worth keeping for a person.
 *
 * Near-duplicates add nothing and make every comparison slower, and a hundred
 * frames of the same person standing still is exactly what a camera produces.
 * Something genuinely different — another angle, another light — is what
 * improves recognition.
 */
export function isUsefulExample(embedding: number[], person: Person, ceiling = 0.92): boolean {
  if (person.embeddings.length >= 12) return false;
  return !person.embeddings.some((known) => similarity(embedding, known) > ceiling);
}

/**
 * Put `photos` in step with `embeddings`, so an index means the same thing in
 * both.
 *
 * Called when the store is read. People named before the two were aligned
 * have fewer pictures than examples, and the pictures they do have were
 * appended in naming order — so the early ones line up and the rest are
 * honestly unknown.
 */
export function alignPhotos(person: Person): void {
  const photos = person.photos ?? [];
  person.photos = person.embeddings.map((_, index) => photos[index] ?? null);
}

/**
 * Drop one example, returning the picture to delete with it.
 *
 * The embedding goes first and foremost: a picture removed while the numbers
 * behind it stay would leave the wrong face still matching, invisibly, which
 * is worse than not offering the button at all.
 */
export function removeExample(person: Person, index: number): string | null {
  alignPhotos(person);
  if (index < 0 || index >= person.embeddings.length) return null;
  person.embeddings.splice(index, 1);
  const [photo] = person.photos!.splice(index, 1);
  return photo ?? null;
}
