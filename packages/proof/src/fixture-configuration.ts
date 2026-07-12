import {
  FixtureSchema,
  computeFixtureConfigurationHash,
  type SerializedFixture
} from '@matchseal/domain'

export function computeSerializedFixtureConfigurationHash(
  serializedFixture: SerializedFixture
): `0x${string}` {
  const fixture = FixtureSchema.parse({
    ...serializedFixture,
    refereeFeeUnits: BigInt(serializedFixture.refereeFeeUnits)
  })
  return computeFixtureConfigurationHash(fixture)
}
