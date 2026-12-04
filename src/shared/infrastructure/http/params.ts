import { identifierSchema, parseContract, uuidSchema } from '../../application/contract';

export function parseUuidParam(value: string, name: string): string {
  return parseContract(uuidSchema, value, name);
}

export function parseIdentifierParam(value: string, name: string): string {
  return parseContract(identifierSchema, value, name);
}
