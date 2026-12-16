export type NormalizedLogSeverity = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export type LogLevelFilter = 'info' | 'error' | 'debug';

const KNOWN_SEVERITIES = new Set<NormalizedLogSeverity>([
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
]);

/**
 * Normalizes raw capture levels to canonical severity without mutating stored log entries:
 * - console: 'log' | 'debug' | 'trace' -> 'debug' (preserving 'info' | 'warn' | 'error' | 'fatal')
 * - native:  'trace' | 'debug' | 'unknown' -> 'debug' (preserving 'info' | 'warn' | 'error' | 'fatal')
 */
export function normalizeLogSeverity(
  type: string,
  levelOrSeverity?: string | null,
): NormalizedLogSeverity {
  const raw = typeof levelOrSeverity === 'string' ? levelOrSeverity.trim().toLowerCase() : '';
  if (type === 'console') {
    if (raw === 'log' || raw === 'debug' || raw === 'trace' || !raw) {
      return 'debug';
    }
    if (KNOWN_SEVERITIES.has(raw as NormalizedLogSeverity)) {
      return raw as NormalizedLogSeverity;
    }
    return 'debug';
  }
  if (type === 'native') {
    if (raw === 'trace' || raw === 'debug' || raw === 'unknown' || !raw) {
      return 'debug';
    }
    if (KNOWN_SEVERITIES.has(raw as NormalizedLogSeverity)) {
      return raw as NormalizedLogSeverity;
    }
    return 'debug';
  }
  if (raw === 'log' || raw === 'trace' || raw === 'unknown') {
    return 'debug';
  }
  if (KNOWN_SEVERITIES.has(raw as NormalizedLogSeverity)) {
    return raw as NormalizedLogSeverity;
  }
  return 'info';
}

export function matchesLogLevelFilter(
  severity: NormalizedLogSeverity,
  filter: LogLevelFilter = 'info',
): boolean {
  if (filter === 'debug') {
    return true;
  }
  if (filter === 'error') {
    return severity === 'warn' || severity === 'error' || severity === 'fatal';
  }
  return severity !== 'debug';
}
