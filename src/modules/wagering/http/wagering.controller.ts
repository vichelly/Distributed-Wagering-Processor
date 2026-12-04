import { Body, Controller, Get, Headers, HttpStatus, Param, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBody, ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { SchemaObject } from '@nestjs/swagger';
import type { Response } from 'express';
import { NoopAuthGuard } from '../../../shared/infrastructure/http/auth';
import { MONEY_SCHEMA, PROBLEM_SCHEMA } from '../../../shared/infrastructure/http/openapi-schemas';
import { parseIdentifierParam, parseUuidParam } from '../../../shared/infrastructure/http/params';
import { ApiErrorCode, ApiProblem } from '../../../shared/infrastructure/http/problem';
import { componentLogger } from '../../../shared/infrastructure/observability/logger';
import { Metrics } from '../../../shared/infrastructure/observability/metrics';
import { currentContext, enrichContext } from '../../../shared/infrastructure/observability/request-context';
import { ProcessWagerTransaction, type ProcessWagerResult } from '../application/process-wager-transaction';
import { GetWagerTransaction } from '../application/queries';
import { parseIdempotencyKey, parseWagerPayload } from '../application/wager-contract';
import type { WagerTransaction } from '../domain/wager-transaction';
import { recordWagerResult } from '../infrastructure/record-wager-metrics';

export function transactionView(tx: WagerTransaction) {
  return {
    transactionId: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    status: tx.status,
    failureCode: tx.failureCode ?? null,
    referenceExternalTransactionId: tx.referenceExternalTransactionId ?? null,
    referenceTransactionId: tx.referenceTransactionId ?? null,
    balanceAfter: tx.balanceAfter?.toJSON() ?? null,
    attempts: tx.attempts,
    nextAttemptAt: tx.nextAttemptAt?.toISOString() ?? null,
    createdAt: tx.createdAt.toISOString(),
    processedAt: tx.processedAt?.toISOString() ?? null,
  };
}

const SUBMISSION_SCHEMA: SchemaObject = {
  type: 'object',
  required: ['providerId', 'externalTransactionId', 'playerId', 'walletId', 'roundId', 'gameId', 'kind', 'money'],
  properties: {
    providerId: { type: 'string', example: 'provider-a' },
    externalTransactionId: { type: 'string', example: 'transaction-123' },
    playerId: { type: 'string', format: 'uuid' },
    walletId: { type: 'string', format: 'uuid' },
    roundId: { type: 'string', example: 'round-987' },
    gameId: { type: 'string', example: 'fortune-chimp' },
    kind: { type: 'string', enum: ['BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'] },
    money: MONEY_SCHEMA,
    referenceExternalTransactionId: { type: 'string', description: 'Required for REFUND and ROLLBACK; optional for WIN' },
  },
};

@ApiTags('wagering')
@UseGuards(NoopAuthGuard)
@Controller()
export class WageringController {
  private readonly logger = componentLogger('wagering');

  constructor(
    private readonly processWager: ProcessWagerTransaction,
    private readonly getTransaction: GetWagerTransaction,
    private readonly metrics: Metrics,
  ) {}

  @Post('wagering/transactions')
  @ApiOperation({ summary: 'Submit a wager operation (idempotent by Idempotency-Key)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true, example: 'provider-a:transaction-123' })
  @ApiBody({ schema: SUBMISSION_SCHEMA })
  @ApiResponse({ status: 201, description: 'Processed' })
  @ApiResponse({ status: 200, description: 'Replay of a processed operation' })
  @ApiResponse({ status: 202, description: 'Accepted, waiting for the referenced transaction' })
  @ApiResponse({ status: 400, description: 'INVALID_PAYLOAD', schema: PROBLEM_SCHEMA })
  @ApiResponse({ status: 409, description: 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH | DUPLICATE_EXTERNAL_TRANSACTION' })
  @ApiResponse({ status: 422, description: 'Rejected by a business rule (failureCode)' })
  @ApiResponse({ status: 503, description: 'INFRA_UNAVAILABLE — retry with the same Idempotency-Key' })
  async submit(
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const idempotencyKey = parseIdempotencyKey(idempotencyKeyHeader);
    const payload = parseWagerPayload(body);
    enrichContext({ walletId: payload.walletId, providerId: payload.providerId });
    const correlationId = currentContext()?.correlationId ?? 'unknown';

    const started = performance.now();
    // Transient failures propagate to ProblemDetailsFilter (503 + Retry-After), which also counts them.
    const result = await this.processWager.execute({ payload, idempotencyKey, source: 'http', context: { correlationId } });
    recordWagerResult(this.metrics, result, 'http', payload.kind, (performance.now() - started) / 1000);
    return this.respond(result, response);
  }

  @Get('wagering/transactions/:transactionId')
  @ApiOperation({ summary: 'Get a wager transaction by internal id' })
  async byId(@Param('transactionId') transactionIdParam: string) {
    const transactionId = parseUuidParam(transactionIdParam, 'transactionId');
    const tx = await this.getTransaction.byId(transactionId);
    if (!tx) {
      throw new ApiProblem(HttpStatus.NOT_FOUND, ApiErrorCode.NotFound, 'Transaction not found', `Transaction ${transactionId} does not exist`);
    }
    return transactionView(tx);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  @ApiOperation({ summary: 'Get a wager transaction by provider and provider transaction id' })
  async byProviderExternalId(
    @Param('providerId') providerIdParam: string,
    @Param('externalTransactionId') externalIdParam: string,
  ) {
    const providerId = parseIdentifierParam(providerIdParam, 'providerId');
    const externalTransactionId = parseIdentifierParam(externalIdParam, 'externalTransactionId');
    const tx = await this.getTransaction.byProviderExternalId(providerId, externalTransactionId);
    if (!tx) {
      throw new ApiProblem(
        HttpStatus.NOT_FOUND,
        ApiErrorCode.NotFound,
        'Transaction not found',
        `Transaction ${externalTransactionId} of ${providerId} does not exist`,
      );
    }
    return transactionView(tx);
  }

  private respond(result: ProcessWagerResult, response: Response) {
    switch (result.outcome) {
      case 'PROCESSED':
      case 'PENDING_REFERENCE':
      case 'REJECTED': {
        const tx = result.transaction;
        enrichContext({ transactionId: tx.id });
        this.logger.info(
          { kind: tx.kind, status: tx.status, failureCode: tx.failureCode, replay: result.replay },
          'wager transaction handled',
        );
        const body = {
          transactionId: tx.id,
          status: tx.status,
          balance: result.balance.toJSON(),
          ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
          idempotentReplay: result.replay,
        };
        if (result.outcome === 'PROCESSED') {
          response.status(result.replay ? HttpStatus.OK : HttpStatus.CREATED);
          return body;
        }
        if (result.outcome === 'PENDING_REFERENCE') {
          response.status(HttpStatus.ACCEPTED).setHeader('Location', `/wagering/transactions/${tx.id}`);
          return body;
        }
        // Business rejection: the transaction exists and is queryable, so the body is the
        // same result shape as other outcomes, with a stable failureCode (also as `code`).
        response.status(HttpStatus.UNPROCESSABLE_ENTITY);
        return { ...body, code: tx.failureCode, correlationId: currentContext()?.correlationId ?? 'unknown' };
      }
      case 'IDEMPOTENCY_CONFLICT':
        throw new ApiProblem(
          HttpStatus.CONFLICT,
          ApiErrorCode.IdempotencyKeyPayloadMismatch,
          'Idempotency key reused with a different payload',
          'This Idempotency-Key was already used for a different operation; use a new key.',
          { transactionId: result.existing.id },
        );
      case 'DUPLICATE_EXTERNAL_TRANSACTION':
        throw new ApiProblem(
          HttpStatus.CONFLICT,
          ApiErrorCode.DuplicateExternalTransaction,
          'Provider transaction already registered under another idempotency key',
          'This (providerId, externalTransactionId) was already submitted with a different Idempotency-Key.',
          result.existing ? { transactionId: result.existing.id } : {},
        );
      case 'WALLET_NOT_FOUND':
        throw new ApiProblem(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ApiErrorCode.WalletNotFound,
          'Wallet not found',
          'The walletId does not exist; fix the payload.',
        );
      case 'DUPLICATE_MESSAGE':
        throw new Error('Inbox duplicates cannot happen on the HTTP channel');
    }
  }
}
