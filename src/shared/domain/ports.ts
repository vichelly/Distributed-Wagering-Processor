/** Source of the current time. Injected so that domain logic and tests are deterministic. */
export interface Clock {
  now(): Date;
}

/** Generates time-ordered unique identifiers (UUID v7: B-tree friendly). */
export interface IdGenerator {
  next(): string;
}

/** Cryptographic digest used for payload fingerprints (SHA-256, lowercase hex). */
export interface Hasher {
  sha256Hex(input: string): string;
}

export const CLOCK = Symbol('Clock');
export const ID_GENERATOR = Symbol('IdGenerator');
export const HASHER = Symbol('Hasher');
