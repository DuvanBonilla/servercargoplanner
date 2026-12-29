/** Texto comparable: minúsculas, sin tildes ni signos ("M/N Maersk-Bogor" -> "m n maersk bogor") */
export const normalizeVesselName = (text: unknown) =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Grupos de 3 letras de cada palabra, con espacios de borde para dar peso al inicio */
const trigrams = (text: string) => {
  const set = new Set<string>();
  for (const word of text.split(' ')) {
    const padded = `  ${word} `;
    for (let i = 0; i <= padded.length - 3; i++) set.add(padded.slice(i, i + 3));
  }
  return set;
};

const MIN_SIMILARITY = 0.35;

/**
 * Nombres parecidos a uno mal escrito ("MAERKS BOGOR" -> "MAERSK BOGOR"),
 * del más al menos parecido. Los trigramas poco comunes pesan más: así
 * cuenta "BOGOR" y no el "MAERSK" que comparten cientos de buques.
 */
export function rankSimilar<T extends { searchText: string }>(term: string, vessels: T[], limit: number): T[] {
  const query = trigrams(term);
  const sets = vessels.map((v) => trigrams(v.searchText));
  const frequency = new Map<string, number>();
  for (const set of sets) for (const t of set) frequency.set(t, (frequency.get(t) ?? 0) + 1);
  const weight = (t: string) => Math.log(1 + vessels.length / (1 + (frequency.get(t) ?? 0)));
  const total = (set: Set<string>) => [...set].reduce((sum, t) => sum + weight(t), 0);
  const queryWeight = total(query);

  return vessels
    .map((vessel, i) => {
      const shared = [...query].reduce((sum, t) => (sets[i].has(t) ? sum + weight(t) : sum), 0);
      return { vessel, score: shared ? (2 * shared) / (queryWeight + total(sets[i])) : 0 };
    })
    .filter((r) => r.score >= MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.vessel);
}
