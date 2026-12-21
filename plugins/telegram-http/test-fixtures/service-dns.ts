import { spyOn } from 'bun:test'
import type { LookupAddress } from 'node:dns'
import * as dns from 'node:dns/promises'

// Select the all:true overload used by the service connector.
const resolver: { lookup(host: string, options: { all: true; family: 4 | 6 }): Promise<LookupAddress[]> } = dns
export function mockLookup(answer: (family: 4 | 6) => Promise<LookupAddress[]>) {
  return spyOn(resolver, 'lookup').mockImplementation((_host, { family }) => answer(family))
}
