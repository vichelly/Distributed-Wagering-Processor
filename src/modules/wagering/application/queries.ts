import { Inject, Injectable } from '@nestjs/common';
import type { WagerTransaction } from '../domain/wager-transaction';
import { WAGER_TRANSACTION_REPOSITORY, type WagerTransactionRepository } from './ports';

@Injectable()
export class GetWagerTransaction {
  constructor(@Inject(WAGER_TRANSACTION_REPOSITORY) private readonly transactions: WagerTransactionRepository) {}

  byId(transactionId: string): Promise<WagerTransaction | undefined> {
    return this.transactions.findById(transactionId);
  }

  byProviderExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined> {
    return this.transactions.findByProviderExternalId(providerId, externalTransactionId);
  }
}
