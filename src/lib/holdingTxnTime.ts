/** MAX_SAFE_INTEGER is reserved, so every persisted timestamp remains restorable. */
export function isValidHoldingTxnTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
}

export function requireHoldingTxnTime(value: number): number {
  if (!isValidHoldingTxnTime(value)) throw new Error('HOLDING_TXN_TIMESTAMP_OVERFLOW');
  return value;
}
