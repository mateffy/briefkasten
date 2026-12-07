/**
 * Rendezvous (highest random weight) hashing: a key goes to the instance with the highest
 * `hash(key, instance)`: FNV-1a 64-bit, mixed. When an instance leaves, only its keys move; when one joins, about 1/n
 * of the keys move to it. No virtual nodes, no ring to keep: O(instances) per key, and a group
 * has tens of instances, not thousands.
 */

const FNV_OFFSET = 0xcbf2_9ce4_8422_2325n;
const FNV_PRIME = 0x100_0000_01b3n;
const MASK = 0xffff_ffff_ffff_ffffn;

/** FNV-1a, 64-bit, over the UTF-8 bytes of a text. */
export function fnv1a64(text: string): bigint {
  let hash = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(text)) {
    hash = ((hash ^ BigInt(byte)) * FNV_PRIME) & MASK;
  }
  return hash;
}

/** Mixes a hash's bits (splitmix64's finalizer), so close keys spread evenly over the instances. */
export function mix64(value: bigint): bigint {
  let z = value & MASK;
  z = ((z ^ (z >> 30n)) * 0xbf58_476d_1ce4_e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d0_49bb_1331_11ebn) & MASK;
  return z ^ (z >> 31n);
}

/** The instance a key belongs to among the given ones; nothing when there is none. */
export function ownerOf(key: string, instances: readonly string[]): string | undefined {
  let best: string | undefined;
  let weight = -1n;
  for (const instance of instances) {
    const each = mix64(fnv1a64(`${key}\u0000${instance}`));
    if (each > weight || (each === weight && best !== undefined && instance < best)) {
      best = instance;
      weight = each;
    }
  }
  return best;
}
