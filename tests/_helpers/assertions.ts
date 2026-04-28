// Test helper: assert a value is defined and narrow its type.

export function mustBeDefined<T>(value: T | undefined | null, label = 'value'): T {
  if (value === undefined || value === null) {
    throw new Error(`expected ${label} to be defined, was ${String(value)}`);
  }
  return value;
}
