import { dropLegacySnapshotCaches, LEGACY_SNAPSHOT_KEY } from './companion-cache';

/**
 * The localStorage list cache is gone: the encrypted view cache (companion-cache.ts) replaced it. This shim only removes the old keys
 * (every scope) so nothing stale or unencrypted stays on the device after the upgrade.
 */
export { LEGACY_SNAPSHOT_KEY };
export function clearSnapshotCache() { dropLegacySnapshotCaches(); }
