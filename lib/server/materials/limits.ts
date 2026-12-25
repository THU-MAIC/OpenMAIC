/** What a deployment may set about the extraction and the clean-up of materials. */

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/** Extractions one process runs at once. */
export function materialExtractionConcurrency(): number {
  return positiveIntegerEnv('OPENMAIC_MATERIAL_EXTRACTION_CONCURRENCY', 2);
}

/** One owner's extractions running at once, across every process. */
export function perOwnerExtractionLimit(): number {
  return positiveIntegerEnv('OPENMAIC_MATERIAL_EXTRACTION_PER_OWNER', 2);
}

/** The largest result one extraction may store (its text and images). */
export function maxExtractionResultBytes(): number {
  return positiveIntegerEnv('OPENMAIC_MATERIAL_EXTRACTION_MAX_RESULT_MB', 100) * 1024 * 1024;
}

/** How long an unfinished upload reservation is kept before reclamation. */
export function unusedMaterialTtlMs(): number {
  return positiveIntegerEnv('OPENMAIC_UNUSED_MATERIAL_TTL_HOURS', 24) * 60 * 60 * 1000;
}
