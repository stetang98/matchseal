export function groupedUnits(value: string): string {
  try {
    return BigInt(value).toLocaleString('en-US')
  } catch {
    return value
  }
}
