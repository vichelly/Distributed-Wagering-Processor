import { Module } from '@nestjs/common';
import { OpenWallet } from './application/open-wallet';
import { GetLedgerPage, GetWallet, ReconcileWallet } from './application/queries';
import { WalletsController } from './http/wallets.controller';

@Module({
  controllers: [WalletsController],
  providers: [OpenWallet, GetWallet, GetLedgerPage, ReconcileWallet],
})
export class WalletModule {}
