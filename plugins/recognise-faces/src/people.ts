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
   * Paths to the crops this person was named from.
   *
   * Recognition does not need these — the embeddings are what matching uses,
   * and this code used to delete the picture the moment a face was named, so
   * that naming somebody did not put a photograph of them on the disk for
   * good. They are kept now because a list of names with no faces beside them
   * is hard to check: there is no way to see that "Aji" is five pictures of
   * Aji and not three of him and two of a neighbour, which is exactly the
   * mistake that quietly ruins recognition. Forgetting a person deletes them.
   */
  photos?: string[];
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
 */
export const DEFAULT_THRESHOLD = 0.45;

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
