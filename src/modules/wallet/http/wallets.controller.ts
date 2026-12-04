import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { moneySchema, parseContract, uuidSchema } from '../../../shared/application/contract';
import { Money } from '../../../shared/domain/money';
import { NoopAuthGuard } from '../../../shared/infrastructure/http/auth';
import { parseUuidParam } from '../../../shared/infrastructure/http/params';
import { ApiErrorCode, ApiProblem } from '../../../shared/infrastructure/http/problem';
import { componentLogger } from '../../../shared/infrastructure/observability/logger';
import { Metrics } from '../../../shared/infrastructure/observability/metrics';
import { currentContext, enrichContext } from '../../../shared/infrastructure/observability/request-context';
import { OpenWallet } from '../application/open-wallet';
import { GetLedgerPage, GetWallet, LEDGER_PAGE_DEFAULT_LIMIT, LEDGER_PAGE_MAX_LIMIT, ReconcileWallet } from '../application/queries';
import type { Wallet } from '../domain/wallet';
import { decodeLedgerCursor, encodeLedgerCursor, parseLimit } from './ledger-cursor';
import { MONEY_SCHEMA, PROBLEM_SCHEMA } from '../../../shared/infrastructure/http/openapi-schemas';

const openWalletSchema = z.object({ playerId: uuidSchema, initialBalance: moneySchema }).strict();

function walletView(wallet: Wallet) {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    balance: wallet.balance.toJSON(),
    version: wallet.version,
    createdAt: wallet.createdAt.toISOString(),
    updatedAt: wallet.updatedAt.toISOString(),
  };
}

function walletNotFound(walletId: string): ApiProblem {
  return new ApiProblem(HttpStatus.NOT_FOUND, ApiErrorCode.NotFound, 'Wallet not found', `Wallet ${walletId} does not exist`);
}

@ApiTags('wallets')
@UseGuards(NoopAuthGuard)
@Controller('wallets')
export class WalletsController {
  private readonly logger = componentLogger('wallets');

  constructor(
    private readonly openWallet: OpenWallet,
    private readonly getWallet: GetWallet,
    private readonly getLedgerPage: GetLedgerPage,
    private readonly reconcileWallet: ReconcileWallet,
    private readonly metrics: Metrics,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Open a wallet; a positive initial balance is recorded as an OPENING credit' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['playerId', 'initialBalance'],
      properties: { playerId: { type: 'string', format: 'uuid' }, initialBalance: MONEY_SCHEMA },
    },
  })
  @ApiResponse({ status: 201, description: 'Wallet created' })
  @ApiResponse({ status: 409, description: 'WALLET_ALREADY_EXISTS', schema: PROBLEM_SCHEMA })
  async open(@Body() body: unknown) {
    const input = parseContract(openWalletSchema, body);
    const result = await this.openWallet.execute({
      playerId: input.playerId,
      initialBalance: Money.from(input.initialBalance),
      context: { correlationId: currentContext()?.correlationId ?? 'unknown' },
    });
    if (result.outcome === 'ALREADY_EXISTS') {
      throw new ApiProblem(
        HttpStatus.CONFLICT,
        ApiErrorCode.WalletAlreadyExists,
        'Wallet already exists',
        `Player ${input.playerId} already has a ${input.initialBalance.currency} wallet`,
      );
    }
    enrichContext({ walletId: result.wallet.id });
    this.logger.info({ currency: result.wallet.currency }, 'wallet opened');
    const { id, playerId, balance, version } = walletView(result.wallet);
    return { id, playerId, balance, version };
  }

  @Get(':walletId')
  @ApiOperation({ summary: 'Get a wallet' })
  async get(@Param('walletId') walletIdParam: string) {
    const walletId = parseUuidParam(walletIdParam, 'walletId');
    const wallet = await this.getWallet.execute(walletId);
    if (!wallet) {
      throw walletNotFound(walletId);
    }
    return walletView(wallet);
  }

  @Get(':walletId/ledger')
  @ApiOperation({ summary: 'Ledger entries, newest first, with an opaque stable cursor' })
  async ledger(
    @Param('walletId') walletIdParam: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limitParam?: string,
  ) {
    const walletId = parseUuidParam(walletIdParam, 'walletId');
    const beforeSeq = decodeLedgerCursor(cursor);
    const limit = parseLimit(limitParam, LEDGER_PAGE_DEFAULT_LIMIT, LEDGER_PAGE_MAX_LIMIT);
    const page = await this.getLedgerPage.execute(walletId, beforeSeq, limit);
    if (!page) {
      throw walletNotFound(walletId);
    }
    return {
      walletId,
      items: page.entries.map(({ entry }) => ({
        id: entry.id,
        transactionId: entry.transactionId,
        walletVersion: entry.walletVersion,
        direction: entry.direction,
        money: entry.money.toJSON(),
        balanceBefore: entry.balanceBefore.toJSON(),
        balanceAfter: entry.balanceAfter.toJSON(),
        createdAt: entry.createdAt.toISOString(),
      })),
      nextCursor: page.nextBeforeSeq === undefined ? null : encodeLedgerCursor(page.nextBeforeSeq),
    };
  }

  @Post(':walletId/reconciliation')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Compare the stored balance with the balance rebuilt from the ledger (never corrects)' })
  async reconcile(@Param('walletId') walletIdParam: string) {
    const walletId = parseUuidParam(walletIdParam, 'walletId');
    enrichContext({ walletId });
    const report = await this.reconcileWallet.execute(walletId);
    if (!report) {
      throw walletNotFound(walletId);
    }
    if (!report.consistent) {
      this.metrics.reconciliationMismatches.inc();
      this.logger.error(
        {
          storedBalance: report.storedBalance.toJSON(),
          calculatedBalance: report.calculatedBalance.toJSON(),
          difference: report.difference.toJSON(),
          checkedEntries: report.checkedEntries,
        },
        'reconciliation mismatch: stored balance diverges from ledger',
      );
    }
    return {
      walletId: report.walletId,
      storedBalance: report.storedBalance.toJSON(),
      calculatedBalance: report.calculatedBalance.toJSON(),
      difference: report.difference.toJSON(),
      consistent: report.consistent,
      checkedEntries: report.checkedEntries,
    };
  }
}
