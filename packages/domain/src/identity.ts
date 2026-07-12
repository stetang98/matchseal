const HexSignerIdentitySchema = /^(?:0[xX])?((?:[0-9A-Fa-f]{2})+)$/

export function normalizeSignerIdentity(identity: string): string {
  const hexBytes = HexSignerIdentitySchema.exec(identity)?.[1]
  return hexBytes === undefined ? identity : `0x${hexBytes.toLowerCase()}`
}

export function signerIdentitiesEqual(left: string, right: string): boolean {
  return normalizeSignerIdentity(left) === normalizeSignerIdentity(right)
}
