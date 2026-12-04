import type { SchemaObject } from '@nestjs/swagger';

/** OpenAPI fragments. Money is always documented as strings — never as numbers. */
export const MONEY_SCHEMA: SchemaObject = {
  type: 'object',
  required: ['amount', 'currency'],
  properties: {
    amount: { type: 'string', pattern: '^(0|[1-9]\\d{0,14})\\.\\d{2}$', example: '25.00' },
    currency: { type: 'string', pattern: '^[A-Z]{3}$', example: 'BRL' },
  },
};

export const PROBLEM_SCHEMA: SchemaObject = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    detail: { type: 'string' },
    code: { type: 'string' },
    correlationId: { type: 'string' },
  },
};
